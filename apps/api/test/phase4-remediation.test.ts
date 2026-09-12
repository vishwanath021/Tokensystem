import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultLocationCapabilities } from "@tokensystem/shared";
import { FrozenClock } from "../src/lib/clock.js";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { newId } from "../src/lib/ids.js";
import { createPrismaMockProviderStore } from "../src/infrastructure/mock-provider-state.js";
import { createTenantRunner } from "../src/infrastructure/tenant-tx.js";
import { DEFAULT_RATE_LIMITS, MemoryRateLimiter } from "../src/infrastructure/rate-limit.js";
import { expireStaleUpiAttempt } from "../src/modules/payment/expiry-service.js";
import { MockUpiPaymentProvider } from "../src/modules/payment/mock-upi-provider.js";
import { mockPaymentTestEndpointsEnabled } from "../src/modules/payment/payment-routes.js";
import { reconcilePendingPayments } from "../src/modules/payment/reconciliation.js";
import { WEBHOOK_MAX_BODY_BYTES } from "../src/modules/payment/webhook-service.js";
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

describe("Phase 4 remediation", () => {
  const clock = new FrozenClock(new Date("2026-09-12T07:00:00.000Z"));
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let cookie: string;
  let deviceId: string;
  let keyHex: string;
  let catalogKey: string;
  let accountPublicId: string;
  let accountId: string;

  beforeAll(async () => {
    ensureMigrated();
    process.env.MOCK_WHSEC_A ??= "mock-webhook-secret-a";
    harness = await buildTestApp(
      clock,
      new MemoryRateLimiter(clock, {
        ...DEFAULT_RATE_LIMITS,
        orderIp: { limit: 10_000, windowMs: 60_000 },
        orderLocation: { limit: 10_000, windowMs: 60_000 },
        paymentIp: { limit: 10_000, windowMs: 60_000 },
        paymentLocation: { limit: 10_000, windowMs: 60_000 },
        cashConfirmUser: { limit: 10_000, windowMs: 60_000 },
        cashConfirmLocation: { limit: 10_000, windowMs: 60_000 },
      }),
    );
    org = await seedOrg(harness.bypass, "PayRem");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    await harness.bypass.locationSettings.update({
      where: { locationId: org.locationId },
      data: { capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true } },
    });
    const pairing = await harness.app.inject({
      method: "POST",
      url: "/devices/pairing-codes",
      headers: cookieHeader(cookie),
      payload: { locationId: org.locationId, type: "KIOSK", name: "Rem kiosk" },
    });
    const redeemed = await harness.app.inject({
      method: "POST",
      url: "/devices/redeem",
      payload: { pairingCode: pairing.json().pairingCode },
    });
    deviceId = redeemed.json().deviceId;
    keyHex = redeemed.json().deviceSigningKey;
    const account = await staff("POST", "/provider-accounts", {
      provider: "MOCK_UPI",
      externalMerchantId: `rem-${newId().slice(0, 8)}`,
      secretRef: "env:MOCK_WHSEC_A",
    });
    accountPublicId = account.json().publicId;
    accountId = account.json().id;
    await staff("PATCH", `/locations/${org.locationId}/settings`, { providerAccountId: accountId });
    const tax = await staff("POST", `/locations/${org.locationId}/tax-rates`, {
      code: `GST_${newId().slice(0, 6)}`,
      name: "GST",
      rateBps: 0,
      inclusive: true,
    });
    const menu = await staff("POST", `/locations/${org.locationId}/menus`, { name: "Rem menu" });
    const category = await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/categories`, {
      name: "Tiffins",
    });
    await staff("POST", `/locations/${org.locationId}/categories/${category.json().id}/items`, {
      name: "Idli",
      basePricePaise: "8000",
      taxRateId: tax.json().id,
    });
    await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/publish`, {});
    const published = await staff("GET", `/locations/${org.locationId}/menu/published`);
    catalogKey = published.json().menus[0].categories[0].items[0].catalogKey;
  });

  afterAll(async () => {
    await harness.bypass.outboxEvent.updateMany({
      where: { processedAt: null },
      data: { processedAt: new Date() },
    });
    await closeTestApp(harness);
  });

  async function staff(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) {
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
      deviceId,
      keyHex,
      ts: clock.unixSeconds(),
      method,
      path,
      rawBody: payload === undefined ? "" : JSON.stringify(payload),
    }).headers;
  }

  async function kiosk(method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown, extra: Record<string, string> = {}) {
    return harness.app.inject({
      method,
      url,
      headers: { ...deviceHeaders(method, url.split("?")[0]!, payload), ...extra },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  function access(token: string) {
    return { "x-order-access": token };
  }

  async function placedOrder() {
    const draft = await kiosk("POST", "/orders/drafts", { fulfillmentType: "DINE_IN" });
    const added = await kiosk(
      "POST",
      `/orders/${draft.json().order.id}/items`,
      { itemCatalogKey: catalogKey, quantity: 1, expectedRevision: draft.json().order.revision },
      access(draft.json().orderAccessToken),
    );
    const placed = await kiosk(
      "POST",
      `/orders/${draft.json().order.id}/place`,
      {
        expectedRevision: added.json().order.revision,
        expectedTotalPaise: added.json().order.totalPaise,
        fulfillmentType: "DINE_IN",
      },
      { ...access(draft.json().orderAccessToken), "idempotency-key": newId() },
    );
    expect(placed.statusCode).toBe(200);
    return {
      order: placed.json().order as { id: string; totalPaise: string },
      token: draft.json().orderAccessToken as string,
    };
  }

  async function createUpi(orderId: string, token: string) {
    const created = await kiosk("POST", `/orders/${orderId}/payments`, { method: "UPI" }, access(token));
    expect(created.statusCode).toBe(200);
    return created.json().payment as { id: string };
  }

  async function webhook(paymentId: string, extras: { status?: string; amountPaise?: string; eventId?: string } = {}) {
    const payment = await harness.bypass.payment.findUnique({ where: { id: paymentId } });
    const rawBody = JSON.stringify({
      eventId: extras.eventId,
      eventType: `payment.${(extras.status ?? "SUCCEEDED").toLowerCase()}`,
      providerPaymentId: payment?.providerPaymentId,
      status: extras.status ?? "SUCCEEDED",
      amountPaise: extras.amountPaise ?? payment?.amountPaise.toString(),
    });
    const signature = hmacSha256Hex(Buffer.from(process.env.MOCK_WHSEC_A!, "utf8"), rawBody);
    return harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/${accountPublicId}`,
      headers: { "content-type": "application/json", "x-mock-signature": signature },
      payload: rawBody,
    });
  }

  describe("R1 webhook acknowledgement", () => {
    it("acknowledges processed success, failed, mismatch, and duplicate-capture redeliveries", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const first = await webhook(payment.id, { eventId: `ok-${payment.id}` });
      expect(first.statusCode).toBe(200);
      const again = await webhook(payment.id, { eventId: `ok-${payment.id}` });
      expect(again.statusCode).toBe(200);
      expect(again.json().duplicate).toBe(true);
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
      expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: placed.order.id, eventType: "OrderConfirmed" } })).toBe(1);

      const failedOrder = await placedOrder();
      const failedPay = await createUpi(failedOrder.order.id, failedOrder.token);
      expect((await webhook(failedPay.id, { status: "FAILED", eventId: `fail-${failedPay.id}` })).statusCode).toBe(200);
      const failAgain = await webhook(failedPay.id, { status: "FAILED", eventId: `fail-${failedPay.id}` });
      expect(failAgain.statusCode).toBe(200);
      expect(failAgain.json().duplicate).toBe(true);
      expect(await harness.bypass.payment.findUnique({ where: { id: failedPay.id } })).toMatchObject({ status: "FAILED" });
      expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: failedPay.id, eventType: "PaymentFailed" } })).toBe(1);

      const mismatchOrder = await placedOrder();
      const mismatchPay = await createUpi(mismatchOrder.order.id, mismatchOrder.token);
      expect((await webhook(mismatchPay.id, { amountPaise: "100", eventId: `mm-${mismatchPay.id}` })).statusCode).toBe(200);
      const mmAgain = await webhook(mismatchPay.id, { amountPaise: "100", eventId: `mm-${mismatchPay.id}` });
      expect(mmAgain.statusCode).toBe(200);
      expect(mmAgain.json().duplicate).toBe(true);
      expect(await harness.bypass.refund.count({ where: { paymentId: mismatchPay.id, reason: "AMOUNT_MISMATCH" } })).toBe(1);
      expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: mismatchPay.id, eventType: "PaymentAmountMismatch" } })).toBe(1);
      expect(await harness.bypass.auditLog.count({ where: { entityId: mismatchPay.id, action: "PAYMENT_AMOUNT_MISMATCH" } })).toBe(1);

      const dupOrder = await placedOrder();
      const winner = await createUpi(dupOrder.order.id, dupOrder.token);
      expect((await webhook(winner.id, { eventId: `win-${winner.id}` })).statusCode).toBe(200);
      const second = await harness.bypass.payment.create({
        data: {
          id: newId(),
          organizationId: org.organizationId,
          restaurantId: org.restaurantId,
          locationId: org.locationId,
          orderId: dupOrder.order.id,
          method: "UPI",
          provider: "MOCK_UPI",
          status: "PENDING",
          amountPaise: 8000n,
          providerAccountId: accountId,
          providerPaymentId: `mockpay_dup_${newId().slice(0, 8)}`,
          idempotencyKey: newId(),
        },
      });
      expect((await webhook(second.id, { eventId: `dup-${second.id}` })).statusCode).toBe(200);
      const dupAgain = await webhook(second.id, { eventId: `dup-${second.id}` });
      expect(dupAgain.statusCode).toBe(200);
      expect(dupAgain.json().duplicate).toBe(true);
      expect(await harness.bypass.payment.count({ where: { orderId: dupOrder.order.id, status: "SUCCEEDED" } })).toBe(1);
      expect(await harness.bypass.payment.count({ where: { orderId: dupOrder.order.id, status: "SUCCEEDED_DUPLICATE" } })).toBe(1);
      expect(await harness.bypass.token.count({ where: { orderId: dupOrder.order.id } })).toBe(1);
      expect(await harness.bypass.refund.count({ where: { paymentId: second.id, reason: "DOUBLE_CAPTURE" } })).toBe(1);
      expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: second.id, eventType: "PaymentDuplicateDetected" } })).toBe(1);
    });

    it("retries an inbox row that exists with processed_at NULL", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const row = await harness.bypass.payment.findUnique({ where: { id: payment.id } });
      const eventId = `retry-${payment.id}`;
      await harness.bypass.inboxEvent.create({
        data: {
          id: newId(),
          organizationId: org.organizationId,
          providerAccountId: accountId,
          provider: "MOCK_UPI",
          providerEventId: eventId,
          eventType: "payment.succeeded",
          providerPaymentId: row!.providerPaymentId,
          normalizedStatus: "SUCCEEDED",
          payloadHash: "pending",
          receivedAt: clock.now(),
        },
      });
      const first = await webhook(payment.id, { eventId });
      expect(first.statusCode).toBe(200);
      expect(first.json().duplicate).not.toBe(true);
      const inbox = await harness.bypass.inboxEvent.findFirst({
        where: { providerAccountId: accountId, providerEventId: eventId },
      });
      expect(inbox?.processedAt).toBeTruthy();
      expect(inbox?.locationId).toBe(org.locationId);
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    });
  });

  describe("R2 amount mismatch", () => {
    it("treats higher and lower captures as terminal mismatch and allows a replacement", async () => {
      for (const amount of ["100", "9000"]) {
        const placed = await placedOrder();
        const payment = await createUpi(placed.order.id, placed.token);
        expect((await webhook(payment.id, { amountPaise: amount, eventId: `amt-${amount}-${payment.id}` })).statusCode).toBe(200);
        const row = await harness.bypass.payment.findUnique({ where: { id: payment.id } });
        expect(row?.status).toBe("CAPTURED_MISMATCH");
        expect(row?.capturedAmountPaise?.toString()).toBe(amount);
        const order = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
        expect(order?.status).toBe("AWAITING_PAYMENT");
        expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(0);
        const next = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "UPI" }, access(placed.token));
        expect(next.statusCode).toBe(200);
        expect(next.json().payment.id).not.toBe(payment.id);
        expect(next.json().payment.status).toBe("PENDING");
      }
    });
  });

  describe("R3 durable mock reconciliation", () => {
    it("finalizes from a separately constructed provider after durable SUCCEEDED without a webhook", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const row = await harness.bypass.payment.findUnique({ where: { id: payment.id } });
      await harness.app.context.mockUpi.setStatus(accountId, row!.providerPaymentId!, "SUCCEEDED", 8000n);
      const workerProvider = new MockUpiPaymentProvider(createPrismaMockProviderStore(harness.prisma));
      expect(workerProvider).not.toBe(harness.app.context.mockUpi);
      await harness.bypass.payment.update({
        where: { id: payment.id },
        data: { createdAt: new Date(clock.now().getTime() - 3 * 60 * 1000) },
      });
      const withTenant = createTenantRunner(harness.prisma);
      const first = await reconcilePendingPayments(withTenant, clock, workerProvider, org.organizationId, 60_000);
      expect(first.finalized).toBeGreaterThanOrEqual(1);
      expect(await harness.bypass.order.findUnique({ where: { id: placed.order.id } })).toMatchObject({ status: "CONFIRMED" });
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
      const hook = await webhook(payment.id, { eventId: `after-recon-${payment.id}` });
      expect(hook.statusCode).toBe(200);
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
      expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: placed.order.id, eventType: "OrderConfirmed" } })).toBe(1);
      expect(await harness.bypass.refund.count({ where: { paymentId: payment.id } })).toBe(0);
    });
  });

  describe("R5 mock simulate guard", () => {
    it("is disabled in production even when the flag is true", async () => {
      expect(mockPaymentTestEndpointsEnabled({ NODE_ENV: "production", MOCK_PAYMENT_TEST_ENDPOINTS: true })).toBe(false);
      const production = await buildTestApp(clock, undefined, testConfig({ NODE_ENV: "production", MOCK_PAYMENT_TEST_ENDPOINTS: "true" }));
      const res = await production.app.inject({
        method: "POST",
        url: `/internal/mock-payments/${newId()}/simulate`,
        payload: { orderId: newId(), outcome: "succeed" },
      });
      expect(res.statusCode).toBe(404);
      await closeTestApp(production);
    });

    it("is unavailable when the flag is false and available when true in test", async () => {
      expect(mockPaymentTestEndpointsEnabled({ NODE_ENV: "test", MOCK_PAYMENT_TEST_ENDPOINTS: false })).toBe(false);
      expect(mockPaymentTestEndpointsEnabled({ NODE_ENV: "test", MOCK_PAYMENT_TEST_ENDPOINTS: true })).toBe(true);
      const disabled = await buildTestApp(clock, undefined, testConfig({ NODE_ENV: "test", MOCK_PAYMENT_TEST_ENDPOINTS: "false" }));
      const off = await disabled.app.inject({
        method: "POST",
        url: `/internal/mock-payments/${newId()}/simulate`,
        payload: { orderId: newId(), outcome: "succeed" },
      });
      expect(off.statusCode).toBe(404);
      await closeTestApp(disabled);
      const on = await harness.app.inject({
        method: "POST",
        url: `/internal/mock-payments/${newId()}/simulate`,
        payload: { orderId: newId(), outcome: "succeed" },
      });
      expect(on.statusCode).not.toBe(404);
    });
  });

  describe("R6 expires_at", () => {
    it("does not expire a payment whose expires_at is still in the future", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      await harness.bypass.payment.update({
        where: { id: payment.id },
        data: {
          createdAt: new Date(clock.now().getTime() - 60 * 60 * 1000),
          expiresAt: new Date(clock.now().getTime() + 10 * 60 * 1000),
        },
      });
      const withTenant = createTenantRunner(harness.prisma);
      const result = await withTenant(org.organizationId, (tx) =>
        expireStaleUpiAttempt(tx, clock, org.organizationId, payment.id),
      );
      expect(result.changed).toBe(false);
      expect(await harness.bypass.payment.findUnique({ where: { id: payment.id } })).toMatchObject({ status: "PENDING" });
    });

    it("fails a payment after expires_at and then allows a new UPI attempt", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      await harness.bypass.payment.update({
        where: { id: payment.id },
        data: { expiresAt: new Date(clock.now().getTime() - 1000) },
      });
      const withTenant = createTenantRunner(harness.prisma);
      const result = await withTenant(org.organizationId, (tx) =>
        expireStaleUpiAttempt(tx, clock, org.organizationId, payment.id),
      );
      expect(result.changed).toBe(true);
      expect(await harness.bypass.payment.findUnique({ where: { id: payment.id } })).toMatchObject({ status: "FAILED" });
      const next = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "UPI" }, access(placed.token));
      expect(next.statusCode).toBe(200);
      expect(next.json().payment.id).not.toBe(payment.id);
    });
  });

  describe("R7 webhook body limit", () => {
    it("rejects an oversized webhook before inbox persistence", async () => {
      const before = await harness.bypass.inboxEvent.count({ where: { providerAccountId: accountId } });
      const huge = `${"A".repeat(WEBHOOK_MAX_BODY_BYTES + 64)}`;
      const res = await harness.app.inject({
        method: "POST",
        url: `/webhooks/payments/${accountPublicId}`,
        headers: { "content-type": "application/json", "x-mock-signature": "00".repeat(32) },
        payload: huge,
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).not.toBe(200);
      expect(await harness.bypass.inboxEvent.count({ where: { providerAccountId: accountId } })).toBe(before);
    });
  });

  describe("R8 inbox location", () => {
    it("writes location_id when the payment is resolved", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const eventId = `loc-${payment.id}`;
      expect((await webhook(payment.id, { eventId })).statusCode).toBe(200);
      const inbox = await harness.bypass.inboxEvent.findFirst({
        where: { providerAccountId: accountId, providerEventId: eventId },
      });
      expect(inbox?.locationId).toBe(org.locationId);
    });
  });

  describe("R9 cash confirm limiter", () => {
    it("rate-limits repeated cash confirmations", async () => {
      const placed = await placedOrder();
      const cash = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "CASH" }, access(placed.token));
      const tight = await buildTestApp(
        clock,
        new MemoryRateLimiter(clock, {
          ...DEFAULT_RATE_LIMITS,
          cashConfirmUser: { limit: 1, windowMs: 60_000 },
          cashConfirmLocation: { limit: 1, windowMs: 60_000 },
        }),
      );
      const tightCookie = (await login(tight.app, org.slug, org.ownerEmail, org.password)).cookie!;
      const first = await tight.app.inject({
        method: "POST",
        url: `/locations/${org.locationId}/payments/${cash.json().payment.id}/confirm-cash`,
        headers: cookieHeader(tightCookie),
      });
      expect(first.statusCode).toBe(200);
      const second = await tight.app.inject({
        method: "POST",
        url: `/locations/${org.locationId}/payments/${cash.json().payment.id}/confirm-cash`,
        headers: cookieHeader(tightCookie),
      });
      expect(second.statusCode).toBe(429);
      await tight.bypass.outboxEvent.updateMany({
        where: { organizationId: org.organizationId, processedAt: null },
        data: { processedAt: new Date() },
      });
      await closeTestApp(tight);
    });
  });
});
