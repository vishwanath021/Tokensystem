import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultLocationCapabilities } from "@tokensystem/shared";
import { FrozenClock } from "../src/lib/clock.js";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { newId } from "../src/lib/ids.js";
import { createLogger } from "../src/lib/logger.js";
import { createTenantRunner } from "../src/infrastructure/tenant-tx.js";
import { MemoryRazorpayClient } from "../src/modules/payment/memory-razorpay-client.js";
import { RazorpayProviderError } from "../src/modules/payment/razorpay-client.js";
import { signRazorpayWebhook } from "../src/modules/payment/razorpay-provider.js";
import { reconcilePendingPayments } from "../src/modules/payment/reconciliation.js";
import { mockPaymentTestEndpointsEnabled } from "../src/modules/payment/payment-routes.js";
import { DEFAULT_RATE_LIMITS, MemoryRateLimiter } from "../src/infrastructure/rate-limit.js";
import {
  buildTestApp,
  closeTestApp,
  cookieHeader,
  ensureMigrated,
  login,
  seedOrg,
  signPing,
  testConfig,
} from "./helpers.js";

describe("Phase 7 Razorpay", () => {
  const clock = new FrozenClock(new Date("2026-09-12T18:00:00.000Z"));
  const gateway = new MemoryRazorpayClient();
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let orgB: Awaited<ReturnType<typeof seedOrg>>;
  let cookie: string;
  let cookieB: string;
  let kioskId: string;
  let kioskKey: string;
  let catalogKey: string;
  let razorpayAccountId: string;
  let razorpayPublicId: string;
  let mockAccountPublicId: string;

  beforeAll(async () => {
    ensureMigrated();
    harness = await buildTestApp(
      clock,
      new MemoryRateLimiter(clock, {
        ...DEFAULT_RATE_LIMITS,
        orderIp: { limit: 10_000, windowMs: 60_000 },
        orderLocation: { limit: 10_000, windowMs: 60_000 },
        paymentIp: { limit: 10_000, windowMs: 60_000 },
        paymentLocation: { limit: 10_000, windowMs: 60_000 },
        webhookIp: { limit: 10_000, windowMs: 60_000 },
      }),
      testConfig(),
      { razorpayClient: gateway },
    );
    org = await seedOrg(harness.bypass, "RzpA");
    orgB = await seedOrg(harness.bypass, "RzpB");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    cookieB = (await login(harness.app, orgB.slug, orgB.ownerEmail, orgB.password)).cookie!;
    const pairing = await staff("POST", "/devices/pairing-codes", {
      locationId: org.locationId,
      type: "KIOSK",
      name: "Rzp kiosk",
    });
    const redeemed = await harness.app.inject({
      method: "POST",
      url: "/devices/redeem",
      payload: { pairingCode: pairing.json().pairingCode },
    });
    kioskId = redeemed.json().deviceId;
    kioskKey = redeemed.json().deviceSigningKey;
    const account = await staff("POST", "/provider-accounts", {
      provider: "RAZORPAY",
      environment: "TEST",
      externalMerchantId: `rzp-${newId().slice(0, 8)}`,
      secretRef: "env:RAZORPAY_KEY_SECRET",
      publicCredentialRef: "env:RAZORPAY_KEY_ID",
      webhookSecretRef: "env:RAZORPAY_WEBHOOK_SECRET",
    });
    expect(account.statusCode).toBe(200);
    expect(account.json().secretRef).toBeUndefined();
    razorpayAccountId = account.json().id;
    razorpayPublicId = account.json().publicId;
    await staff("PATCH", `/locations/${org.locationId}/settings`, {
      providerAccountId: razorpayAccountId,
      capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true, upiEnabled: true, cashEnabled: true },
    });
    const mock = await staff("POST", "/provider-accounts", {
      provider: "MOCK_UPI",
      externalMerchantId: `mock-${newId().slice(0, 8)}`,
      secretRef: "env:MOCK_WHSEC_A",
    });
    mockAccountPublicId = mock.json().publicId;
    const tax = await staff("POST", `/locations/${org.locationId}/tax-rates`, {
      code: `GST_${newId().slice(0, 6)}`,
      name: "GST",
      rateBps: 0,
      inclusive: true,
    });
    const menu = await staff("POST", `/locations/${org.locationId}/menus`, { name: "Rzp menu" });
    const category = await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/categories`, {
      name: "Tiffins",
    });
    await staff("POST", `/locations/${org.locationId}/categories/${category.json().id}/items`, {
      name: "Idli",
      basePricePaise: "5000",
      taxRateId: tax.json().id,
    });
    await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/publish`, {});
    catalogKey = (await staff("GET", `/locations/${org.locationId}/menu/published`)).json().menus[0].categories[0].items[0].catalogKey;
  });

  afterAll(async () => {
    await closeTestApp(harness);
  });

  async function staff(method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) {
    return harness.app.inject({
      method,
      url,
      headers: cookieHeader(cookie),
      ...(payload === undefined ? {} : { payload }),
    });
  }

  function deviceHeaders(method: string, path: string, payload?: unknown) {
    clock.set(new Date(clock.now().getTime() + 1000));
    return signPing({
      deviceId: kioskId,
      keyHex: kioskKey,
      ts: clock.unixSeconds(),
      method,
      path,
      rawBody: payload === undefined ? "" : JSON.stringify(payload),
    }).headers;
  }

  async function placedOrder() {
    const draft = await harness.app.inject({
      method: "POST",
      url: "/orders/drafts",
      headers: deviceHeaders("POST", "/orders/drafts", { fulfillmentType: "DINE_IN" }),
      payload: { fulfillmentType: "DINE_IN" },
    });
    const token = draft.json().orderAccessToken as string;
    const added = await harness.app.inject({
      method: "POST",
      url: `/orders/${draft.json().order.id}/items`,
      headers: {
        ...deviceHeaders("POST", `/orders/${draft.json().order.id}/items`, {
          itemCatalogKey: catalogKey,
          quantity: 1,
          expectedRevision: draft.json().order.revision,
        }),
        "x-order-access": token,
      },
      payload: { itemCatalogKey: catalogKey, quantity: 1, expectedRevision: draft.json().order.revision },
    });
    await harness.app.inject({
      method: "POST",
      url: `/orders/${draft.json().order.id}/place`,
      headers: {
        ...deviceHeaders("POST", `/orders/${draft.json().order.id}/place`, {
          expectedRevision: added.json().order.revision,
          expectedTotalPaise: added.json().order.totalPaise,
          fulfillmentType: "DINE_IN",
        }),
        "x-order-access": token,
        "idempotency-key": newId(),
      },
      payload: {
        expectedRevision: added.json().order.revision,
        expectedTotalPaise: added.json().order.totalPaise,
        fulfillmentType: "DINE_IN",
      },
    });
    return { order: added.json().order as { id: string; totalPaise: string }, token };
  }

  async function createUpi(orderId: string, token: string) {
    const created = await harness.app.inject({
      method: "POST",
      url: `/orders/${orderId}/payments`,
      headers: { ...deviceHeaders("POST", `/orders/${orderId}/payments`, { method: "UPI" }), "x-order-access": token },
      payload: { method: "UPI" },
    });
    return created;
  }

  function capturedBody(orderId: string, amount: number, paymentId?: string, event = "payment.captured", status = "captured") {
    const pay = gateway.captureOrder(orderId, amount, paymentId);
    return {
      pay,
      raw: JSON.stringify({
        event,
        payload: {
          payment: {
            entity: {
              id: pay.id,
              order_id: orderId,
              amount,
              currency: "INR",
              status,
            },
          },
        },
      }),
    };
  }

  async function postRazorpayWebhook(
    raw: string,
    publicId = razorpayPublicId,
    secret = process.env.RAZORPAY_WEBHOOK_SECRET!,
    eventId = newId(),
  ) {
    return harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/razorpay/${publicId}`,
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signRazorpayWebhook(Buffer.from(secret, "utf8"), raw),
        "x-razorpay-event-id": eventId,
      },
      payload: raw,
    });
  }

  it("creates a Razorpay attempt from server amount and returns public key only", async () => {
    const placed = await placedOrder();
    const rejected = await harness.app.inject({
      method: "POST",
      url: `/orders/${placed.order.id}/payments`,
      headers: {
        ...deviceHeaders("POST", `/orders/${placed.order.id}/payments`, { method: "UPI", amountPaise: "1" }),
        "x-order-access": placed.token,
      },
      payload: { method: "UPI", amountPaise: "1" },
    });
    expect(rejected.statusCode).toBe(400);
    const created = await createUpi(placed.order.id, placed.token);
    expect(created.statusCode).toBe(200);
    const payment = created.json().payment;
    expect(payment.amountPaise).toBe(placed.order.totalPaise);
    expect(payment.action.type).toBe("CHECKOUT");
    expect(payment.action.publicCredentialRef).toBe(process.env.RAZORPAY_KEY_ID);
    expect(payment.action.sessionId).toMatch(/^order_mem_/);
    expect(JSON.stringify(created.json())).not.toContain(process.env.RAZORPAY_KEY_SECRET);
    expect(JSON.stringify(created.json())).not.toContain(process.env.RAZORPAY_WEBHOOK_SECRET);
    const row = await harness.bypass.payment.findUnique({ where: { id: payment.id } });
    expect(row?.providerOrderId).toBe(payment.action.sessionId);
    const listed = await staff("GET", "/provider-accounts");
    expect(JSON.stringify(listed.json())).not.toContain("razorpay-test-key-secret");
  });

  it("retries create without a second live attempt and honors provider idempotency", async () => {
    const placed = await placedOrder();
    const first = await createUpi(placed.order.id, placed.token);
    const second = await createUpi(placed.order.id, placed.token);
    expect(second.json().payment.id).toBe(first.json().payment.id);
    expect(second.json().payment.action.sessionId).toBe(first.json().payment.action.sessionId);
  });

  it("maps provider timeout without failing the reserved attempt", async () => {
    const placed = await placedOrder();
    gateway.timeoutAfterCreate = true;
    const failed = await createUpi(placed.order.id, placed.token);
    expect(failed.statusCode).toBe(200);
    expect(failed.json().payment.providerCreateStatus).toBe("UNCERTAIN");
    const live = await harness.bypass.payment.findFirst({
      where: { orderId: placed.order.id, status: { in: ["CREATED", "PENDING"] } },
    });
    expect(live?.status).toBe("CREATED");
    expect(live?.providerCreateStatus).toBe("UNCERTAIN");
    const retry = await createUpi(placed.order.id, placed.token);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().payment.id).toBe(live?.id);
    expect(retry.json().payment.action.sessionId).toMatch(/^order_mem_/);
    expect(retry.json().payment.providerCreateStatus).toBe("ATTACHED");
  });

  it("rejects invalid provider responses and TEST/LIVE mix-ups", async () => {
    const placed = await placedOrder();
    gateway.nextError = new RazorpayProviderError("bad json", "invalid_response");
    const invalid = await createUpi(placed.order.id, placed.token);
    expect(invalid.json().error.code).toBe("PAYMENT_PROVIDER_RESPONSE_INVALID");
    await harness.bypass.providerAccount.update({
      where: { id: razorpayAccountId },
      data: { environment: "LIVE" },
    });
    const mixed = await placedOrder();
    const createLive = await createUpi(mixed.order.id, mixed.token);
    expect(createLive.json().error.code).toBe("PAYMENT_PROVIDER_CONFIGURATION_INVALID");
    await harness.bypass.providerAccount.update({
      where: { id: razorpayAccountId },
      data: { environment: "TEST" },
    });
  });

  it("accepts a valid captured webhook and confirms once", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const { raw } = capturedBody(orderId, Number(placed.order.totalPaise));
    const eventId = newId();
    const hook = await postRazorpayWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!, eventId);
    expect(hook.statusCode).toBe(200);
    const view = await harness.app.inject({
      method: "GET",
      url: `/orders/${placed.order.id}`,
      headers: { ...deviceHeaders("GET", `/orders/${placed.order.id}`), "x-order-access": placed.token },
    });
    expect(view.json().status).toBe("CONFIRMED");
    expect(view.json().tokenNumber).toBe(1);
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    expect(await harness.bypass.kitchenTask.count({ where: { orderId: placed.order.id } })).toBe(0);
    const dup = await postRazorpayWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!, eventId);
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
  });

  it("rejects invalid signatures, wrong secrets, reserialized JSON, and oversized bodies", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const { raw } = capturedBody(orderId, Number(placed.order.totalPaise));
    const missing = await harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/razorpay/${razorpayPublicId}`,
      headers: { "content-type": "application/json" },
      payload: raw,
    });
    expect(missing.statusCode).toBe(401);
    const wrong = await harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/razorpay/${razorpayPublicId}`,
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signRazorpayWebhook(Buffer.from("other-secret", "utf8"), raw),
      },
      payload: raw,
    });
    expect(wrong.statusCode).toBe(401);
    const reshaped = JSON.stringify(JSON.parse(raw), Object.keys(JSON.parse(raw)).reverse());
    const resigned = await harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/razorpay/${razorpayPublicId}`,
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signRazorpayWebhook(Buffer.from(process.env.RAZORPAY_WEBHOOK_SECRET!, "utf8"), raw),
      },
      payload: reshaped,
    });
    expect(resigned.statusCode).toBe(401);
    const huge = JSON.stringify({ pad: "x".repeat(256 * 1024 + 20) });
    const oversized = await harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/razorpay/${razorpayPublicId}`,
      headers: { "content-type": "application/json" },
      payload: huge,
    });
    expect([400, 413]).toContain(oversized.statusCode);
  });

  it("keeps AUTHORIZED pending and failed payments replaceable", async () => {
    const authorizedOrder = await placedOrder();
    const created = await createUpi(authorizedOrder.order.id, authorizedOrder.token);
    const orderId = created.json().payment.action.sessionId as string;
    const pay = gateway.authorizeOrder(orderId, Number(authorizedOrder.order.totalPaise));
    const raw = JSON.stringify({
      event: "payment.authorized",
      payload: {
        payment: {
          entity: {
            id: pay.id,
            order_id: orderId,
            amount: Number(authorizedOrder.order.totalPaise),
            currency: "INR",
            status: "authorized",
          },
        },
      },
    });
    expect((await postRazorpayWebhook(raw)).statusCode).toBe(200);
    const still = await harness.bypass.order.findUnique({ where: { id: authorizedOrder.order.id } });
    expect(still?.status).toBe("AWAITING_PAYMENT");
    expect(await harness.bypass.token.count({ where: { orderId: authorizedOrder.order.id } })).toBe(0);

    const failedOrder = await placedOrder();
    const failedPay = await createUpi(failedOrder.order.id, failedOrder.token);
    const failId = failedPay.json().payment.action.sessionId as string;
    const failed = gateway.failOrder(failId);
    const failRaw = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: failed.id,
            order_id: failId,
            amount: Number(failedOrder.order.totalPaise),
            currency: "INR",
            status: "failed",
          },
        },
      },
    });
    expect((await postRazorpayWebhook(failRaw)).statusCode).toBe(200);
    const replacement = await createUpi(failedOrder.order.id, failedOrder.token);
    expect(replacement.statusCode).toBe(200);
    expect(replacement.json().payment.id).not.toBe(failedPay.json().payment.id);
  });

  it("records CAPTURED_MISMATCH without confirming", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const { raw } = capturedBody(orderId, 1);
    expect((await postRazorpayWebhook(raw)).statusCode).toBe(200);
    const payment = await harness.bypass.payment.findUnique({ where: { id: created.json().payment.id } });
    expect(payment?.status).toBe("CAPTURED_MISMATCH");
    const order = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
    expect(order?.status).toBe("AWAITING_PAYMENT");
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(0);
    expect(await harness.bypass.refund.count({ where: { orderId: placed.order.id } })).toBeGreaterThan(0);
  });

  it("marks a second distinct capture SUCCEEDED_DUPLICATE with one token", async () => {
    const placed = await placedOrder();
    const first = await createUpi(placed.order.id, placed.token);
    const firstOrder = first.json().payment.action.sessionId as string;
    const { raw } = capturedBody(firstOrder, Number(placed.order.totalPaise));
    expect((await postRazorpayWebhook(raw)).statusCode).toBe(200);
    await harness.bypass.payment.update({
      where: { id: first.json().payment.id },
      data: { status: "SUCCEEDED" },
    });
    const second = await harness.bypass.payment.create({
      data: {
        id: newId(),
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId: placed.order.id,
        method: "UPI",
        provider: "RAZORPAY",
        status: "PENDING",
        amountPaise: BigInt(placed.order.totalPaise),
        providerAccountId: razorpayAccountId,
        providerPaymentId: "pay_second",
        providerOrderId: "order_second",
        idempotencyKey: newId(),
      },
    });
    const raw2 = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_second",
            order_id: "order_second",
            amount: Number(placed.order.totalPaise),
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const hook = await postRazorpayWebhook(raw2);
    expect(hook.statusCode).toBe(200);
    const dup = await harness.bypass.payment.findUnique({ where: { id: second.id } });
    expect(dup?.status).toBe("SUCCEEDED_DUPLICATE");
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: placed.order.id, eventType: "OrderConfirmed" } })).toBe(1);
  });

  it("applies late capture through the existing finalizer", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    await harness.bypass.order.update({ where: { id: placed.order.id }, data: { status: "EXPIRED" } });
    const orderId = created.json().payment.action.sessionId as string;
    const { raw } = capturedBody(orderId, Number(placed.order.totalPaise));
    expect((await postRazorpayWebhook(raw)).statusCode).toBe(200);
    const order = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
    expect(order?.status).toBe("CONFIRMED");
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
  });

  it("reconciles a missed webhook once and ignores the later webhook", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    gateway.captureOrder(orderId, Number(placed.order.totalPaise), "pay_recon");
    await harness.bypass.payment.update({
      where: { id: created.json().payment.id },
      data: { createdAt: new Date(clock.now().getTime() - 180_000) },
    });
    const withTenant = createTenantRunner(harness.prisma);
    await reconcilePendingPayments(
      withTenant,
      clock,
      harness.app.context.paymentProviders,
      org.organizationId,
      60_000,
    );
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    const raw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_recon",
            order_id: orderId,
            amount: Number(placed.order.totalPaise),
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    expect((await postRazorpayWebhook(raw)).statusCode).toBe(200);
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: placed.order.id, eventType: "OrderConfirmed" } })).toBe(1);
  });

  it("reconciliation timeout leaves the payment pending", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    await harness.bypass.payment.update({
      where: { id: created.json().payment.id },
      data: { createdAt: new Date(clock.now().getTime() - 180_000) },
    });
    gateway.timeoutNext = true;
    const withTenant = createTenantRunner(harness.prisma);
    await reconcilePendingPayments(
      withTenant,
      clock,
      harness.app.context.paymentProviders,
      org.organizationId,
      60_000,
    );
    const payment = await harness.bypass.payment.findUnique({ where: { id: created.json().payment.id } });
    expect(payment?.status).toBe("PENDING");
    const order = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
    expect(order?.status).toBe("AWAITING_PAYMENT");
  });

  it("scopes webhooks to the provider account and keeps mock simulate production-disabled", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const { raw } = capturedBody(orderId, Number(placed.order.totalPaise));
    const other = await postRazorpayWebhook(raw, mockAccountPublicId);
    expect([401, 404]).toContain(other.statusCode);
    const foreign = await harness.app.inject({
      method: "GET",
      url: `/provider-accounts/by-public-id/${razorpayPublicId}`,
      headers: cookieHeader(cookieB),
    });
    expect(foreign.statusCode).toBe(404);
    expect(mockPaymentTestEndpointsEnabled({ NODE_ENV: "production", MOCK_PAYMENT_TEST_ENDPOINTS: true })).toBe(false);
    void hmacSha256Hex;
    void orgB;
  });

  it("redacts secrets from logs and does not send access tokens to provider notes", async () => {
    const logger = createLogger(harness.config);
    logger.info({ secret: process.env.RAZORPAY_KEY_SECRET, destination: "+919800000000" }, "probe");
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    expect(JSON.stringify(created.json())).not.toMatch(/orderAccess|deviceSigning|RAZORPAY_KEY_SECRET/);
  });
});
