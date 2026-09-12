import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultLocationCapabilities } from "@tokensystem/shared";
import { FrozenClock } from "../src/lib/clock.js";
import { newId } from "../src/lib/ids.js";
import { createTenantRunner } from "../src/infrastructure/tenant-tx.js";
import { expireUnpaidOrder } from "../src/modules/payment/expiry-service.js";
import { finalizeCapturedPayment } from "../src/modules/payment/finalization-service.js";
import { AppError } from "../src/lib/errors.js";
import { createOrderPaymentHandlingRace } from "../src/modules/payment/payment-service.js";
import { DEFAULT_RATE_LIMITS, MemoryRateLimiter } from "../src/infrastructure/rate-limit.js";
import {
  buildTestApp,
  closeTestApp,
  cookieHeader,
  ensureMigrated,
  login,
  seedOrg,
  signPing,
} from "./helpers.js";

describe("Phase 4 concurrency", () => {
  const clock = new FrozenClock(new Date("2026-09-12T06:00:00.000Z"));
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let cookie: string;
  let deviceId: string;
  let keyHex: string;
  let catalogKey: string;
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
      }),
    );
    org = await seedOrg(harness.bypass, "PayRace");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    await harness.bypass.locationSettings.update({
      where: { locationId: org.locationId },
      data: { capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true } },
    });
    const pairing = await harness.app.inject({
      method: "POST",
      url: "/devices/pairing-codes",
      headers: cookieHeader(cookie),
      payload: { locationId: org.locationId, type: "KIOSK", name: "Race kiosk" },
    });
    const redeemed = await harness.app.inject({
      method: "POST",
      url: "/devices/redeem",
      payload: { pairingCode: pairing.json().pairingCode },
    });
    deviceId = redeemed.json().deviceId;
    keyHex = redeemed.json().deviceSigningKey;
    const account = await harness.app.inject({
      method: "POST",
      url: "/provider-accounts",
      headers: cookieHeader(cookie),
      payload: { provider: "MOCK_UPI", externalMerchantId: `race-${newId().slice(0, 8)}`, secretRef: "env:MOCK_WHSEC_A" },
    });
    accountId = account.json().id;
    await harness.app.inject({
      method: "PATCH",
      url: `/locations/${org.locationId}/settings`,
      headers: cookieHeader(cookie),
      payload: { providerAccountId: accountId },
    });
    const tax = await harness.app.inject({
      method: "POST",
      url: `/locations/${org.locationId}/tax-rates`,
      headers: cookieHeader(cookie),
      payload: { code: `R${newId().slice(0, 6)}`, name: "GST", rateBps: 0, inclusive: true },
    });
    const menu = await harness.app.inject({
      method: "POST",
      url: `/locations/${org.locationId}/menus`,
      headers: cookieHeader(cookie),
      payload: { name: "Race menu" },
    });
    const category = await harness.app.inject({
      method: "POST",
      url: `/locations/${org.locationId}/menus/${menu.json().id}/categories`,
      headers: cookieHeader(cookie),
      payload: { name: "Tiffins" },
    });
    await harness.app.inject({
      method: "POST",
      url: `/locations/${org.locationId}/categories/${category.json().id}/items`,
      headers: cookieHeader(cookie),
      payload: { name: "Dosa", basePricePaise: "8000", taxRateId: tax.json().id },
    });
    await harness.app.inject({
      method: "POST",
      url: `/locations/${org.locationId}/menus/${menu.json().id}/publish`,
      headers: cookieHeader(cookie),
      payload: {},
    });
    const published = await harness.app.inject({
      method: "GET",
      url: `/locations/${org.locationId}/menu/published`,
      headers: cookieHeader(cookie),
    });
    catalogKey = published.json().menus[0].categories[0].items[0].catalogKey;
  });

  afterAll(async () => {
    await harness.bypass.outboxEvent.updateMany({
      where: { organizationId: org.organizationId, processedAt: null },
      data: { processedAt: new Date() },
    });
    await closeTestApp(harness);
  });

  function headers(method: string, path: string, payload?: unknown, extra: Record<string, string> = {}) {
    clock.set(new Date(clock.now().getTime() + 1000));
    return {
      ...signPing({
        deviceId,
        keyHex,
        ts: clock.unixSeconds(),
        method,
        path,
        rawBody: payload === undefined ? "" : JSON.stringify(payload),
      }).headers,
      ...extra,
    };
  }

  async function placed() {
    const draft = await harness.app.inject({
      method: "POST",
      url: "/orders/drafts",
      headers: headers("POST", "/orders/drafts", { fulfillmentType: "DINE_IN" }),
      payload: { fulfillmentType: "DINE_IN" },
    });
    const token = draft.json().orderAccessToken as string;
    const added = await harness.app.inject({
      method: "POST",
      url: `/orders/${draft.json().order.id}/items`,
      headers: headers("POST", `/orders/${draft.json().order.id}/items`, {
        itemCatalogKey: catalogKey,
        quantity: 1,
        expectedRevision: draft.json().order.revision,
      }, { "x-order-access": token }),
      payload: { itemCatalogKey: catalogKey, quantity: 1, expectedRevision: draft.json().order.revision },
    });
    const placedOrder = await harness.app.inject({
      method: "POST",
      url: `/orders/${draft.json().order.id}/place`,
      headers: headers("POST", `/orders/${draft.json().order.id}/place`, {
        expectedRevision: added.json().order.revision,
        expectedTotalPaise: added.json().order.totalPaise,
        fulfillmentType: "DINE_IN",
      }, { "x-order-access": token, "idempotency-key": newId() }),
      payload: {
        expectedRevision: added.json().order.revision,
        expectedTotalPaise: added.json().order.totalPaise,
        fulfillmentType: "DINE_IN",
      },
    });
    expect(placedOrder.statusCode).toBe(200);
    return { orderId: placedOrder.json().order.id as string, token };
  }

  it("parallel finalize of the same payment allocates one token", async () => {
    const { orderId, token } = await placed();
    const created = await harness.app.inject({
      method: "POST",
      url: `/orders/${orderId}/payments`,
      headers: headers("POST", `/orders/${orderId}/payments`, { method: "UPI" }, { "x-order-access": token }),
      payload: { method: "UPI" },
    });
    const paymentId = created.json().payment.id as string;
    const withTenant = createTenantRunner(harness.prisma);
    const [a, b] = await Promise.all([
      withTenant(org.organizationId, (tx) =>
        finalizeCapturedPayment(tx, clock, paymentId, {
          organizationId: org.organizationId,
          capturedAmountPaise: 8000n,
          actorType: "SYSTEM",
          source: "WEBHOOK",
        }),
      ),
      withTenant(org.organizationId, (tx) =>
        finalizeCapturedPayment(tx, clock, paymentId, {
          organizationId: org.organizationId,
          capturedAmountPaise: 8000n,
          actorType: "SYSTEM",
          source: "WEBHOOK",
        }),
      ),
    ]);
    expect(new Set([a.tokenNumber, b.tokenNumber]).size).toBe(1);
    expect(await harness.bypass.token.count({ where: { orderId } })).toBe(1);
    expect(await harness.bypass.payment.count({ where: { orderId, status: "SUCCEEDED" } })).toBe(1);
  });

  it("parallel token allocation for two orders is unique", async () => {
    const first = await placed();
    const second = await placed();
    const payA = await harness.app.inject({
      method: "POST",
      url: `/orders/${first.orderId}/payments`,
      headers: headers("POST", `/orders/${first.orderId}/payments`, { method: "UPI" }, { "x-order-access": first.token }),
      payload: { method: "UPI" },
    });
    const payB = await harness.app.inject({
      method: "POST",
      url: `/orders/${second.orderId}/payments`,
      headers: headers("POST", `/orders/${second.orderId}/payments`, { method: "UPI" }, { "x-order-access": second.token }),
      payload: { method: "UPI" },
    });
    const withTenant = createTenantRunner(harness.prisma);
    const [a, b] = await Promise.all([
      withTenant(org.organizationId, (tx) =>
        finalizeCapturedPayment(tx, clock, payA.json().payment.id, {
          organizationId: org.organizationId,
          capturedAmountPaise: 8000n,
          actorType: "SYSTEM",
          source: "WEBHOOK",
        }),
      ),
      withTenant(org.organizationId, (tx) =>
        finalizeCapturedPayment(tx, clock, payB.json().payment.id, {
          organizationId: org.organizationId,
          capturedAmountPaise: 8000n,
          actorType: "SYSTEM",
          source: "WEBHOOK",
        }),
      ),
    ]);
    expect(a.tokenNumber).not.toBe(b.tokenNumber);
  });

  it("parallel UPI create yields one live attempt", async () => {
    const { orderId } = await placed();
    const withTenant = createTenantRunner(harness.prisma);
    const input = {
      organizationId: org.organizationId,
      locationId: org.locationId,
      orderId,
      method: "UPI" as const,
    };
    const results = await Promise.allSettled([
      createOrderPaymentHandlingRace(withTenant, clock, harness.app.context.mockUpi, input),
      createOrderPaymentHandlingRace(withTenant, clock, harness.app.context.mockUpi, input),
    ]);
    const live = await harness.bypass.payment.findMany({
      where: { orderId, status: { in: ["CREATED", "PENDING"] } },
    });
    expect(live).toHaveLength(1);
    expect(results.every((row) => row.status === "fulfilled")).toBe(true);
    const ids = results.flatMap((row) => (row.status === "fulfilled" ? [row.value.id] : []));
    expect(new Set(ids).size).toBe(1);
    expect(results.some((row) => row.status === "rejected" && !(row.reason instanceof AppError))).toBe(false);
  });

  it("parallel UPI vs CASH create returns a domain error not INTERNAL", async () => {
    const { orderId } = await placed();
    const withTenant = createTenantRunner(harness.prisma);
    const base = { organizationId: org.organizationId, locationId: org.locationId, orderId };
    const results = await Promise.allSettled([
      createOrderPaymentHandlingRace(withTenant, clock, harness.app.context.mockUpi, { ...base, method: "UPI" }),
      createOrderPaymentHandlingRace(withTenant, clock, harness.app.context.mockUpi, { ...base, method: "CASH" }),
    ]);
    const fulfilled = results.filter((row) => row.status === "fulfilled");
    const rejected = results.filter((row) => row.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ status: "rejected" });
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toBeInstanceOf(AppError);
      expect((rejected[0].reason as AppError).code).toBe("PAYMENT_ATTEMPT_ACTIVE");
    }
    expect(await harness.bypass.payment.count({ where: { orderId, status: { in: ["CREATED", "PENDING"] } } })).toBe(1);
  });

  it("expiry vs capture serializes on the order lock", async () => {
    const { orderId, token } = await placed();
    const created = await harness.app.inject({
      method: "POST",
      url: `/orders/${orderId}/payments`,
      headers: headers("POST", `/orders/${orderId}/payments`, { method: "UPI" }, { "x-order-access": token }),
      payload: { method: "UPI" },
    });
    const paymentId = created.json().payment.id as string;
    const withTenant = createTenantRunner(harness.prisma);
    const [expireResult, captureResult] = await Promise.allSettled([
      withTenant(org.organizationId, (tx) => expireUnpaidOrder(tx, clock, org.organizationId, orderId)),
      withTenant(org.organizationId, (tx) =>
        finalizeCapturedPayment(tx, clock, paymentId, {
          organizationId: org.organizationId,
          capturedAmountPaise: 8000n,
          actorType: "SYSTEM",
          source: "WEBHOOK",
        }),
      ),
    ]);
    expect(expireResult.status).toBe("fulfilled");
    expect(captureResult.status).toBe("fulfilled");
    const order = await harness.bypass.order.findUnique({ where: { id: orderId } });
    const payment = await harness.bypass.payment.findUnique({ where: { id: paymentId } });
    const tokens = await harness.bypass.token.count({ where: { orderId } });
    expect(order?.status).toBe("CONFIRMED");
    expect(payment?.status).toBe("SUCCEEDED");
    expect(tokens).toBe(1);
  });
});
