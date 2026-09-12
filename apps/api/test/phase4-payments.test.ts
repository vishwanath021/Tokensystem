import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultLocationCapabilities } from "@tokensystem/shared";
import { FrozenClock } from "../src/lib/clock.js";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { newId } from "../src/lib/ids.js";
import { createTenantRunner } from "../src/infrastructure/tenant-tx.js";
import { expireUnpaidOrder } from "../src/modules/payment/expiry-service.js";
import { finalizeCapturedPayment } from "../src/modules/payment/finalization-service.js";
import { reconcilePendingPayments } from "../src/modules/payment/reconciliation.js";
import { DEFAULT_RATE_LIMITS, MemoryRateLimiter } from "../src/infrastructure/rate-limit.js";
import {
  buildTestApp,
  closeTestApp,
  cookieHeader,
  ensureMigrated,
  login,
  seedOrg,
  seedUser,
  signPing,
} from "./helpers.js";

describe("Phase 4 payments and tokens", () => {
  const clock = new FrozenClock(new Date("2026-09-12T04:30:00.000Z"));
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let orgB: Awaited<ReturnType<typeof seedOrg>>;
  let cookie: string;
  let deviceId: string;
  let keyHex: string;
  let catalogKey: string;
  let accountPublicId: string;
  let accountId: string;

  beforeAll(async () => {
    ensureMigrated();
    process.env.MOCK_WHSEC_A = process.env.MOCK_WHSEC_A ?? "mock-webhook-secret-a";
    harness = await buildTestApp(
      clock,
      new MemoryRateLimiter(clock, {
        ...DEFAULT_RATE_LIMITS,
        orderIp: { limit: 10_000, windowMs: 60_000 },
        orderLocation: { limit: 10_000, windowMs: 60_000 },
        paymentIp: { limit: 10_000, windowMs: 60_000 },
        paymentLocation: { limit: 10_000, windowMs: 60_000 },
      }),
    );
    org = await seedOrg(harness.bypass, "PayA");
    orgB = await seedOrg(harness.bypass, "PayB");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    await harness.bypass.locationSettings.update({
      where: { locationId: org.locationId },
      data: { capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true } },
    });
    const pairing = await harness.app.inject({
      method: "POST",
      url: "/devices/pairing-codes",
      headers: cookieHeader(cookie),
      payload: { locationId: org.locationId, type: "KIOSK", name: "Pay kiosk" },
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
      externalMerchantId: `mock-${newId().slice(0, 8)}`,
      secretRef: "env:MOCK_WHSEC_A",
    });
    expect(account.statusCode).toBe(200);
    accountPublicId = account.json().publicId;
    accountId = account.json().id;
    await staff("PATCH", `/locations/${org.locationId}/settings`, { providerAccountId: accountId });

    const tax = await staff("POST", `/locations/${org.locationId}/tax-rates`, {
      code: `GST_${newId().slice(0, 6)}`,
      name: "GST",
      rateBps: 0,
      inclusive: true,
    });
    const menu = await staff("POST", `/locations/${org.locationId}/menus`, { name: "Pay menu" });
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
      where: { organizationId: { in: [org.organizationId, orgB.organizationId] }, processedAt: null },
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
      order: placed.json().order as { id: string; revision: number; totalPaise: string; status: string },
      token: draft.json().orderAccessToken as string,
    };
  }

  async function createUpi(orderId: string, token: string) {
    const created = await kiosk("POST", `/orders/${orderId}/payments`, { method: "UPI" }, access(token));
    expect(created.statusCode).toBe(200);
    return created.json().payment as { id: string; status: string; amountPaise: string };
  }

  async function capture(paymentId: string, extras: { amountPaise?: string; eventId?: string; publicId?: string } = {}) {
    const payment = await harness.bypass.payment.findUnique({ where: { id: paymentId } });
    const rawBody = JSON.stringify({
      eventId: extras.eventId,
      eventType: "payment.succeeded",
      providerPaymentId: payment?.providerPaymentId,
      status: "SUCCEEDED",
      amountPaise: extras.amountPaise ?? payment?.amountPaise.toString(),
    });
    const signature = hmacSha256Hex(Buffer.from(process.env.MOCK_WHSEC_A!, "utf8"), rawBody);
    return harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/${extras.publicId ?? accountPublicId}`,
      headers: { "content-type": "application/json", "x-mock-signature": signature },
      payload: rawBody,
    });
  }

  describe("payment creation", () => {
    it("creates UPI and CASH from the order snapshot and rejects DRAFT/client amount", async () => {
      const placed = await placedOrder();
      const upi = await createUpi(placed.order.id, placed.token);
      expect(upi.status).toBe("PENDING");
      expect(upi.amountPaise).toBe(placed.order.totalPaise);
      const second = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "UPI" }, access(placed.token));
      expect(second.statusCode).toBe(200);
      expect(second.json().payment.id).toBe(upi.id);
      const cashWhileLive = await kiosk(
        "POST",
        `/orders/${placed.order.id}/payments`,
        { method: "CASH" },
        access(placed.token),
      );
      expect(cashWhileLive.json().error.code).toBe("PAYMENT_ATTEMPT_ACTIVE");

      const draft = await kiosk("POST", "/orders/drafts", { fulfillmentType: "DINE_IN" });
      const draftPay = await kiosk(
        "POST",
        `/orders/${draft.json().order.id}/payments`,
        { method: "UPI" },
        access(draft.json().orderAccessToken),
      );
      expect(draftPay.json().error.code).toBe("PAYMENT_NOT_PAYABLE");

      const cashOrder = await placedOrder();
      const money = await kiosk(
        "POST",
        `/orders/${cashOrder.order.id}/payments`,
        { method: "UPI", amountPaise: "1" },
        access(cashOrder.token),
      );
      expect(money.statusCode).toBe(400);
      const tenant = await kiosk(
        "POST",
        `/orders/${cashOrder.order.id}/payments`,
        { method: "UPI", providerAccountId: accountId },
        access(cashOrder.token),
      );
      expect(tenant.statusCode).toBe(400);
      const cash = await kiosk("POST", `/orders/${cashOrder.order.id}/payments`, { method: "CASH" }, access(cashOrder.token));
      expect(cash.statusCode).toBe(200);
      expect(cash.json().payment.status).toBe("PENDING");
      expect(cash.json().payment.instruction).toContain("cashier");
    });

    it("rejects disabled methods and expired/confirmed orders", async () => {
      await staff("PATCH", `/locations/${org.locationId}/settings`, {
        capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true, cashEnabled: false },
      });
      const placed = await placedOrder();
      const cash = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "CASH" }, access(placed.token));
      expect(cash.json().error.code).toBe("PAYMENT_METHOD_DISABLED");
      await staff("PATCH", `/locations/${org.locationId}/settings`, {
        capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true, cashEnabled: true, upiEnabled: true },
        providerAccountId: accountId,
      });

      const expired = await placedOrder();
      await harness.bypass.order.update({ where: { id: expired.order.id }, data: { status: "EXPIRED" } });
      const expiredPay = await kiosk("POST", `/orders/${expired.order.id}/payments`, { method: "UPI" }, access(expired.token));
      expect(expiredPay.json().error.code).toBe("ORDER_PAYMENT_EXPIRED");
    });
  });

  describe("UPI webhook finalization", () => {
    it("finalizes once, allocates one token, and is idempotent", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const first = await capture(payment.id);
      expect(first.statusCode).toBe(200);
      const view = await kiosk("GET", `/orders/${placed.order.id}`, undefined, access(placed.token));
      expect(view.json().status).toBe("CONFIRMED");
      expect(view.json().tokenNumber).toBe(1);
      expect(view.json().payment.status).toBe("SUCCEEDED");
      const tokenRow = await harness.bypass.token.findMany({ where: { orderId: placed.order.id } });
      expect(tokenRow).toHaveLength(1);
      const again = await capture(payment.id);
      expect(again.statusCode).toBe(200);
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
      expect(await harness.bypass.inboxEvent.count({ where: { providerAccountId: accountId } })).toBeGreaterThan(0);
      expect(await harness.bypass.kitchenTask.count({ where: { orderId: placed.order.id } })).toBe(0);
      expect(await harness.bypass.printJob.count({ where: { orderId: placed.order.id } })).toBe(0);
      const confirmed = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "UPI" }, access(placed.token));
      expect(confirmed.json().error.code).toBe("PAYMENT_ALREADY_SUCCEEDED");
    });

    it("rejects invalid signatures and does not write inbox", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const row = await harness.bypass.payment.findUnique({ where: { id: payment.id } });
      const rawBody = JSON.stringify({
        eventType: "payment.succeeded",
        providerPaymentId: row?.providerPaymentId,
        status: "SUCCEEDED",
        amountPaise: row?.amountPaise.toString(),
      });
      const before = await harness.bypass.inboxEvent.count({ where: { providerAccountId: accountId } });
      const bad = await harness.app.inject({
        method: "POST",
        url: `/webhooks/payments/${accountPublicId}`,
        headers: { "content-type": "application/json", "x-mock-signature": "00".repeat(32) },
        payload: rawBody,
      });
      expect(bad.statusCode).toBe(401);
      expect(bad.json().error.code).toBe("WEBHOOK_INVALID");
      expect(await harness.bypass.inboxEvent.count({ where: { providerAccountId: accountId } })).toBe(before);
    });

    it("allows a new UPI attempt after failure", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      await harness.bypass.payment.update({ where: { id: payment.id }, data: { status: "FAILED" } });
      const next = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "UPI" }, access(placed.token));
      expect(next.statusCode).toBe(200);
      expect(next.json().payment.id).not.toBe(payment.id);
    });
  });

  describe("cash", () => {
    it("stays pending until an authorized cashier confirms, then is idempotent", async () => {
      const placed = await placedOrder();
      const cash = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "CASH" }, access(placed.token));
      expect(cash.json().payment.status).toBe("PENDING");
      const anon = await harness.app.inject({
        method: "POST",
        url: `/locations/${org.locationId}/payments/${cash.json().payment.id}/confirm-cash`,
        payload: {},
      });
      expect(anon.statusCode).toBe(401);
      const kioskConfirm = await kiosk("POST", `/locations/${org.locationId}/payments/${cash.json().payment.id}/confirm-cash`, {});
      expect(kioskConfirm.json().error.code).toBe("CASH_CONFIRM_FORBIDDEN");

      const other = await seedUser(harness.bypass, org, {
        role: "CASHIER",
        scopeType: "LOCATION",
        scopeId: org.siblingLocationId,
      });
      const otherLogin = await login(harness.app, org.slug, other.email, other.password);
      const wrong = await harness.app.inject({
        method: "POST",
        url: `/locations/${org.locationId}/payments/${cash.json().payment.id}/confirm-cash`,
        headers: cookieHeader(otherLogin.cookie!),
      });
      expect(wrong.statusCode).toBe(404);

      const first = await staff("POST", `/locations/${org.locationId}/payments/${cash.json().payment.id}/confirm-cash`);
      expect(first.statusCode).toBe(200);
      expect(first.json().tokenNumber).toBeTruthy();
      const second = await staff("POST", `/locations/${org.locationId}/payments/${cash.json().payment.id}/confirm-cash`);
      expect(second.statusCode).toBe(200);
      expect(second.json().tokenNumber).toBe(first.json().tokenNumber);
    });
  });

  describe("late capture, mismatch, duplicate", () => {
    it("reopens an expired unpaid order on late capture", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const withTenant = createTenantRunner(harness.prisma);
      await withTenant(org.organizationId, (tx) => expireUnpaidOrder(tx, clock, org.organizationId, placed.order.id));
      const expired = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
      expect(expired?.status).toBe("EXPIRED");
      const hook = await capture(payment.id);
      expect(hook.statusCode).toBe(200);
      const order = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
      expect(order?.status).toBe("CONFIRMED");
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
      const audit = await harness.bypass.auditLog.findFirst({
        where: { entityId: placed.order.id, action: "UNEXPIRE_ON_CAPTURE" },
      });
      expect(audit).toBeTruthy();
    });

    it("records amount mismatch without confirming or allocating a token", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const hook = await capture(payment.id, { amountPaise: "100" });
      expect(hook.statusCode).toBe(200);
      const order = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
      expect(order?.status).toBe("AWAITING_PAYMENT");
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(0);
      const row = await harness.bypass.payment.findUnique({ where: { id: payment.id } });
      expect(row?.failureCode).toBe("AMOUNT_MISMATCH");
      expect(row?.status).toBe("CAPTURED_MISMATCH");
      expect(await harness.bypass.refund.count({ where: { paymentId: payment.id, reason: "AMOUNT_MISMATCH" } })).toBe(1);
      const replacement = await kiosk("POST", `/orders/${placed.order.id}/payments`, { method: "UPI" }, access(placed.token));
      expect(replacement.statusCode).toBe(200);
      expect(replacement.json().payment.id).not.toBe(payment.id);
    });

    it("stores a second capture as SUCCEEDED_DUPLICATE with one token", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      expect((await capture(payment.id)).statusCode).toBe(200);
      const token = await harness.bypass.token.findFirst({ where: { orderId: placed.order.id } });
      const dup = await harness.bypass.payment.create({
        data: {
          id: newId(),
          organizationId: org.organizationId,
          restaurantId: org.restaurantId,
          locationId: org.locationId,
          orderId: placed.order.id,
          method: "UPI",
          provider: "MOCK_UPI",
          status: "PENDING",
          amountPaise: 8000n,
          providerAccountId: accountId,
          providerPaymentId: `mockpay_dup_${newId().slice(0, 8)}`,
          idempotencyKey: newId(),
        },
      });
      const withTenant = createTenantRunner(harness.prisma);
      const result = await withTenant(org.organizationId, (tx) =>
        finalizeCapturedPayment(tx, clock, dup.id, {
          organizationId: org.organizationId,
          capturedAmountPaise: 8000n,
          actorType: "SYSTEM",
          source: "WEBHOOK",
        }),
      );
      expect(result.kind).toBe("duplicate_capture");
      expect(result.tokenNumber).toBe(token?.tokenNumber);
      expect(await harness.bypass.payment.count({ where: { orderId: placed.order.id, status: "SUCCEEDED" } })).toBe(1);
      expect(await harness.bypass.payment.count({ where: { orderId: placed.order.id, status: "SUCCEEDED_DUPLICATE" } })).toBe(1);
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
      expect(
        await harness.bypass.outboxEvent.count({
          where: { aggregateId: dup.id, eventType: "PaymentDuplicateDetected" },
        }),
      ).toBe(1);
      expect(await harness.bypass.refund.count({ where: { paymentId: dup.id, reason: "DOUBLE_CAPTURE" } })).toBe(1);
    });
  });

  describe("reconciliation and tokens", () => {
    it("finalizes a missed webhook exactly once", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      const row = await harness.bypass.payment.findUnique({ where: { id: payment.id } });
      await harness.app.context.mockUpi.setStatus(accountId, row!.providerPaymentId!, "SUCCEEDED", 8000n);
      await harness.bypass.payment.update({
        where: { id: payment.id },
        data: { createdAt: new Date(clock.now().getTime() - 3 * 60 * 1000) },
      });
      const withTenant = createTenantRunner(harness.prisma);
      const first = await reconcilePendingPayments(
        withTenant,
        clock,
        harness.app.context.mockUpi,
        org.organizationId,
        60_000,
      );
      expect(first.finalized).toBeGreaterThanOrEqual(1);
      const second = await reconcilePendingPayments(
        withTenant,
        clock,
        harness.app.context.mockUpi,
        org.organizationId,
        60_000,
      );
      expect(second.finalized).toBe(0);
      expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    });

    it("uses the location timezone for the token period and allows reuse across locations/dates", async () => {
      await harness.bypass.location.update({ where: { id: org.locationId }, data: { timezone: "Asia/Kolkata" } });
      clock.set(new Date("2026-09-11T18:29:00.000Z"));
      const beforeMidnight = await placedOrder();
      const payA = await createUpi(beforeMidnight.order.id, beforeMidnight.token);
      expect((await capture(payA.id, { eventId: `e-${newId()}` })).statusCode).toBe(200);
      const tokenA = await harness.bypass.token.findFirst({ where: { orderId: beforeMidnight.order.id } });
      expect(tokenA?.periodKey).toBe("2026-09-11");

      clock.set(new Date("2026-09-11T18:31:00.000Z"));
      const afterMidnight = await placedOrder();
      const payB = await createUpi(afterMidnight.order.id, afterMidnight.token);
      expect((await capture(payB.id, { eventId: `e-${newId()}` })).statusCode).toBe(200);
      const tokenB = await harness.bypass.token.findFirst({ where: { orderId: afterMidnight.order.id } });
      expect(tokenB?.periodKey).toBe("2026-09-12");
      expect(tokenA?.tokenNumber).toBe(1);
      const reusedOnLaterDate = await harness.bypass.token.findFirst({
        where: { locationId: org.locationId, periodKey: "2026-09-12", tokenNumber: 1 },
      });
      expect(reusedOnLaterDate).toBeTruthy();
      expect(reusedOnLaterDate?.orderId).not.toBe(tokenA?.orderId);
    });
  });

  describe("RLS and FKs", () => {
    it("isolates payments and tokens and keeps FORCE RLS", async () => {
      const placed = await placedOrder();
      const payment = await createUpi(placed.order.id, placed.token);
      await capture(payment.id, { eventId: `rls-${newId()}` });
      const hidden = await harness.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.organization_id', ${orgB.organizationId}, true)`;
        return {
          payments: await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM payments WHERE id = ${payment.id}::uuid`,
          tokens: await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM tokens WHERE order_id = ${placed.order.id}::uuid`,
          inbox: await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM inbox_events WHERE provider_account_id = ${accountId}::uuid`,
        };
      });
      expect(hidden.payments).toHaveLength(0);
      expect(hidden.tokens).toHaveLength(0);
      expect(hidden.inbox).toHaveLength(0);
      const force = await harness.bypass.$queryRaw<Array<{ relname: string; relforcerowsecurity: boolean }>>`
        SELECT c.relname, c.relforcerowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('payments', 'inbox_events', 'tokens', 'token_sequences', 'refunds', 'payment_events')
      `;
      expect(force).toHaveLength(6);
      expect(force.every((row) => row.relforcerowsecurity)).toBe(true);
    });

    it("rejects orphan and cross-tenant payment/token rows", async () => {
      await expect(
        harness.bypass.payment.create({
          data: {
            id: newId(),
            organizationId: org.organizationId,
            restaurantId: org.restaurantId,
            locationId: org.locationId,
            orderId: newId(),
            method: "CASH",
            provider: "MANUAL",
            status: "PENDING",
            amountPaise: 100n,
            idempotencyKey: newId(),
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);
      await expect(
        harness.bypass.token.create({
          data: {
            id: newId(),
            organizationId: orgB.organizationId,
            restaurantId: orgB.restaurantId,
            locationId: orgB.locationId,
            orderId: newId(),
            tokenNumber: 9,
            periodKey: "2026-09-12",
            allocatedAt: clock.now(),
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);
    });
  });
});
