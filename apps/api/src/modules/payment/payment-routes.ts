import { PAYMENT_METHODS } from "@tokensystem/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { clientIp, hashedRatePart } from "../../infrastructure/rate-limit.js";
import { hmacSha256Hex } from "../../lib/crypto.js";
import { AppError, Errors } from "../../lib/errors.js";
import { COOKIE_NAME, loadStaffFromSession } from "../identity/staff-auth.js";
import { requireCatalogDevice } from "../device/device-auth.js";
import { authenticateDeviceRequest } from "../device/device-service.js";
import { CATALOG_COOKIE, loadCatalogSession } from "../menu/catalog-session.js";
import { ORDER_ACCESS_HEADER } from "../ordering/checkout-service.js";
import { loadOrderAccess } from "../ordering/order-access.js";
import { confirmCashPayment } from "./cash-service.js";
import { getCustomerOrderWithPayment } from "./customer-view.js";
import { createOrderPaymentHandlingRace } from "./payment-service.js";
import { paymentError } from "./payment-errors.js";
import { resolveSecretRef } from "./secrets.js";
import {
  WEBHOOK_MAX_BODY_BYTES,
  applyRecordedWebhook,
  isDeadlockError,
  recordInboxProcessingError,
  upsertWebhookInbox,
} from "./webhook-service.js";

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw Errors.validation("Invalid request", result.error.flatten());
  return result.data;
}

function orderAccessHeader(request: FastifyRequest): string {
  const header = request.headers[ORDER_ACCESS_HEADER];
  if (typeof header !== "string" || header.length < 16) {
    throw Errors.authentication("Order access token required");
  }
  return header;
}

function requestPath(request: FastifyRequest) {
  return request.url.split("?")[0] ?? request.url;
}

export function mockPaymentTestEndpointsEnabled(config: {
  NODE_ENV: string;
  MOCK_PAYMENT_TEST_ENDPOINTS?: boolean;
}) {
  return config.NODE_ENV !== "production" && config.MOCK_PAYMENT_TEST_ENDPOINTS === true;
}

async function boundCustomerOrder(app: FastifyInstance, request: FastifyRequest, orderId: string) {
  const { bootstrap, withTenant, clock, config } = app.context;
  const deviceId = request.headers["x-device-id"];
  const timestamp = request.headers["x-device-ts"];
  const signature = request.headers["x-device-sign"];
  let organizationId: string;
  let locationId: string;
  if (typeof deviceId === "string" && typeof timestamp === "string" && typeof signature === "string") {
    const device = requireCatalogDevice(
      await authenticateDeviceRequest(bootstrap, withTenant, config, clock, {
        deviceId,
        timestamp,
        signature,
        method: request.method,
        path: requestPath(request),
        rawBody: request.rawBody ?? "",
      }),
    );
    organizationId = device.organizationId;
    locationId = device.locationId;
  } else if (request.cookies[CATALOG_COOKIE]) {
    const session = await loadCatalogSession(bootstrap, clock, request.cookies[CATALOG_COOKIE]!);
    organizationId = session.organizationId;
    locationId = session.locationId;
  } else {
    throw Errors.authentication("Device or catalog session required");
  }
  const access = await loadOrderAccess(bootstrap, clock, orderAccessHeader(request), orderId);
  if (access.organizationId !== organizationId || access.locationId !== locationId || access.orderId !== orderId) {
    throw Errors.authentication("Order access denied");
  }
  return { organizationId, locationId, orderId };
}

/** Registers customer payment create, cash confirm, provider webhooks, and mock-PSP test hooks. Success paths enter finalizeCapturedPayment. */
export async function registerPaymentRoutes(app: FastifyInstance) {
  const { clock, withTenant, rateLimiter, mockUpi, bootstrap, paymentProviders } = app.context;

  app.post("/orders/:orderId/payments", async (request) => {
    const params = parse(z.object({ orderId: z.string().uuid() }), request.params);
    const actor = await boundCustomerOrder(app, request, params.orderId);
    const keys = [
      { key: `pay:ip:${hashedRatePart(clientIp(request))}`, policy: rateLimiter.limits.paymentIp },
      { key: `pay:loc:${hashedRatePart(actor.locationId)}`, policy: rateLimiter.limits.paymentLocation },
    ];
    rateLimiter.assertAllowed(keys);
    if (request.body && typeof request.body === "object") {
      for (const key of Object.keys(request.body as object)) {
        if (/amount|paise|provider|organization|location/i.test(key) && key !== "method") {
          throw Errors.validation("Client money and tenant fields are not accepted");
        }
      }
    }
    const body = parse(z.object({ method: z.enum(PAYMENT_METHODS) }).strict(), request.body);
    try {
      const payment = await createOrderPaymentHandlingRace(withTenant, clock, paymentProviders, {
        organizationId: actor.organizationId,
        locationId: actor.locationId,
        orderId: actor.orderId,
        method: body.method,
        requestId: request.requestId,
      });
      rateLimiter.hit(keys);
      return { payment };
    } catch (error) {
      rateLimiter.hit(keys);
      throw error;
    }
  });

  app.get("/orders/:orderId/payment", async (request) => {
    const params = parse(z.object({ orderId: z.string().uuid() }), request.params);
    const actor = await boundCustomerOrder(app, request, params.orderId);
    const view = await withTenant(actor.organizationId, (tx) =>
      getCustomerOrderWithPayment(tx, actor.organizationId, actor.orderId),
    );
    return { payment: view.payment, tokenNumber: view.tokenNumber, orderStatus: view.status };
  });

  app.post("/locations/:locationId/payments/:paymentId/confirm-cash", async (request) => {
    if (request.headers["x-device-id"]) {
      throw paymentError("CASH_CONFIRM_FORBIDDEN", "Kiosk devices cannot confirm cash");
    }
    const userToken = request.cookies[COOKIE_NAME];
    if (!userToken) throw Errors.authentication();
    const user = await loadStaffFromSession(bootstrap, withTenant, clock, userToken);
    const params = parse(
      z.object({ locationId: z.string().uuid(), paymentId: z.string().uuid() }),
      request.params,
    );
    const keys = [
      { key: `cash:user:${hashedRatePart(user.organizationId, user.userId)}`, policy: rateLimiter.limits.cashConfirmUser },
      { key: `cash:loc:${hashedRatePart(params.locationId)}`, policy: rateLimiter.limits.cashConfirmLocation },
    ];
    rateLimiter.assertAllowed(keys);
    try {
      const result = await withTenant(user.organizationId, (tx) =>
        confirmCashPayment(tx, clock, user, params.locationId, params.paymentId, request.requestId),
      );
      rateLimiter.hit(keys);
      return {
        orderId: result.orderId,
        paymentId: result.paymentId,
        orderStatus: result.orderStatus,
        paymentStatus: result.paymentStatus,
        tokenNumber: result.tokenNumber,
      };
    } catch (error) {
      rateLimiter.hit(keys);
      throw error;
    }
  });

  const handleProviderWebhook = async (request: FastifyRequest) => {
    const rawBody = request.rawBody ?? "";
    const bytes = Buffer.byteLength(rawBody, "utf8");
    if (bytes > WEBHOOK_MAX_BODY_BYTES) {
      request.log.warn({ webhookBytes: bytes }, "webhook payload rejected");
      throw Errors.validation("Webhook payload too large");
    }
    const keys = [{ key: `wh:ip:${hashedRatePart(clientIp(request))}`, policy: rateLimiter.limits.webhookIp }];
    rateLimiter.assertAllowed(keys);
    const params = parse(z.object({ publicId: z.string().min(8) }), request.params);
    const account = await bootstrap.lookupProviderAccountByPublicId(params.publicId);
    if (!account || account.status !== "ACTIVE") throw Errors.notFound();
    if (account.provider === "RAZORPAY" && !account.webhook_secret_ref) {
      request.log.warn({ provider: account.provider, publicId: account.public_id }, "razorpay webhook secret missing");
      throw paymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", "Razorpay webhook secret is not configured");
    }
    const secretRef =
      account.provider === "RAZORPAY" ? account.webhook_secret_ref! : account.webhook_secret_ref || account.secret_ref;
    const secret = resolveSecretRef(secretRef);
    const provider = paymentProviders.forAccount(account);
    const verified = await provider.verifyWebhook({
      headers: request.headers as Record<string, string | undefined>,
      rawBody: Buffer.from(rawBody, "utf8"),
      secret,
      providerAccountId: account.id,
    });
    if (!verified.ok) {
      request.log.warn(
        { provider: account.provider, publicId: account.public_id, reason: verified.reason },
        "webhook signature rejected",
      );
      throw paymentError("WEBHOOK_INVALID", "Webhook rejected");
    }
    request.log.info(
      {
        provider: account.provider,
        eventId: verified.normalized.eventId,
        providerPaymentId: verified.normalized.providerPaymentId,
        status: verified.normalized.status,
        amountPaise: verified.normalized.amountPaise.toString(),
      },
      "webhook accepted",
    );
    const inbox = await withTenant(account.organization_id, (tx) =>
      upsertWebhookInbox(tx, {
        organizationId: account.organization_id,
        providerAccountId: account.id,
        provider: account.provider,
        event: verified.normalized,
      }),
    );
    rateLimiter.hit(keys);
    if (inbox.processedAt) {
      return { ok: true, duplicate: true };
    }
    const apply = () =>
      withTenant(account.organization_id, (tx) =>
        applyRecordedWebhook(tx, clock, {
          organizationId: account.organization_id,
          providerAccountId: account.id,
          inboxId: inbox.id,
          event: verified.normalized,
          requestId: request.requestId,
        }),
      );
    try {
      const result = await apply();
      return { ok: true, duplicate: result.duplicate };
    } catch (error) {
      if (isDeadlockError(error)) {
        try {
          const retried = await apply();
          return { ok: true, duplicate: retried.duplicate };
        } catch (retriedError) {
          error = retriedError;
        }
      }
      const message = error instanceof AppError ? error.message : "webhook processing failed";
      await withTenant(account.organization_id, (tx) =>
        recordInboxProcessingError(tx, account.organization_id, inbox.id, message),
      ).catch(() => undefined);
      throw error;
    }
  };

  app.post("/webhooks/payments/:publicId", { bodyLimit: WEBHOOK_MAX_BODY_BYTES }, handleProviderWebhook);
  app.post("/webhooks/payments/razorpay/:publicId", { bodyLimit: WEBHOOK_MAX_BODY_BYTES }, handleProviderWebhook);

  app.post("/internal/mock-payments/:paymentId/simulate", async (request) => {
    if (!mockPaymentTestEndpointsEnabled(app.context.config)) throw Errors.notFound();
    const params = parse(z.object({ paymentId: z.string().uuid() }), request.params);
    const body = parse(
      z.object({
        orderId: z.string().uuid(),
        outcome: z.enum(["succeed", "fail", "amount_mismatch"]),
        amountPaise: z.string().optional(),
        eventId: z.string().optional(),
      }),
      request.body,
    );
    const actor = await boundCustomerOrder(app, request, body.orderId);
    const payment = await withTenant(actor.organizationId, (tx) =>
      tx.payment.findFirst({
        where: { id: params.paymentId, orderId: body.orderId, organizationId: actor.organizationId },
      }),
    );
    if (!payment?.providerAccountId || !payment.providerPaymentId) throw Errors.notFound();
    const accounts = await withTenant(actor.organizationId, (tx) =>
      tx.providerAccount.findFirst({ where: { id: payment.providerAccountId!, organizationId: actor.organizationId } }),
    );
    if (!accounts) throw Errors.notFound();
    const amount = body.outcome === "amount_mismatch" ? (body.amountPaise ?? "1") : payment.amountPaise.toString();
    const status = body.outcome === "fail" ? "FAILED" : "SUCCEEDED";
    await mockUpi.setStatus(
      accounts.id,
      payment.providerPaymentId,
      status === "FAILED" ? "FAILED" : "SUCCEEDED",
      BigInt(amount),
    );
    const simulateBody = JSON.stringify({
      eventId: body.eventId,
      eventType: `payment.${status.toLowerCase()}`,
      providerPaymentId: payment.providerPaymentId,
      status,
      amountPaise: amount,
    });
    const secret = resolveSecretRef(accounts.secretRef);
    const injected = await app.inject({
      method: "POST",
      url: `/webhooks/payments/${accounts.publicId}`,
      headers: { "content-type": "application/json", "x-mock-signature": hmacSha256Hex(secret, simulateBody) },
      payload: simulateBody,
    });
    return { statusCode: injected.statusCode, body: injected.json() };
  });
}
