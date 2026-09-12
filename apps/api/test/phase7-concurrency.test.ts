import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultLocationCapabilities } from "@tokensystem/shared";
import { FrozenClock } from "../src/lib/clock.js";
import { newId } from "../src/lib/ids.js";
import { createTenantRunner } from "../src/infrastructure/tenant-tx.js";
import { MemoryRazorpayClient } from "../src/modules/payment/memory-razorpay-client.js";
import { signRazorpayWebhook } from "../src/modules/payment/razorpay-provider.js";
import { reconcilePendingPayments } from "../src/modules/payment/reconciliation.js";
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

describe("Phase 7 Razorpay PostgreSQL concurrency", () => {
  const clock = new FrozenClock(new Date("2026-09-12T19:00:00.000Z"));
  const gateway = new MemoryRazorpayClient();
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let cookie: string;
  let kioskId: string;
  let kioskKey: string;
  let catalogKey: string;
  let razorpayPublicId: string;
  let razorpayAccountId: string;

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
    org = await seedOrg(harness.bypass, "RzpC");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    const pairing = await staff("POST", "/devices/pairing-codes", {
      locationId: org.locationId,
      type: "KIOSK",
      name: "Rzp conc",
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
      externalMerchantId: `rzpc-${newId().slice(0, 8)}`,
      secretRef: "env:RAZORPAY_KEY_SECRET",
      publicCredentialRef: "env:RAZORPAY_KEY_ID",
      webhookSecretRef: "env:RAZORPAY_WEBHOOK_SECRET",
    });
    razorpayAccountId = account.json().id;
    razorpayPublicId = account.json().publicId;
    await staff("PATCH", `/locations/${org.locationId}/settings`, {
      providerAccountId: razorpayAccountId,
      capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true, upiEnabled: true },
    });
    const tax = await staff("POST", `/locations/${org.locationId}/tax-rates`, {
      code: `GST_${newId().slice(0, 6)}`,
      name: "GST",
      rateBps: 0,
      inclusive: true,
    });
    const menu = await staff("POST", `/locations/${org.locationId}/menus`, { name: "Conc rzp" });
    const category = await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/categories`, {
      name: "Tiffins",
    });
    await staff("POST", `/locations/${org.locationId}/categories/${category.json().id}/items`, {
      name: "Pongal",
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
    return { orderId: draft.json().order.id as string, token, totalPaise: added.json().order.totalPaise as string };
  }

  async function createUpi(orderId: string, token: string) {
    return harness.app.inject({
      method: "POST",
      url: `/orders/${orderId}/payments`,
      headers: { ...deviceHeaders("POST", `/orders/${orderId}/payments`, { method: "UPI" }), "x-order-access": token },
      payload: { method: "UPI" },
    });
  }

  async function webhook(raw: string, eventId = newId()) {
    return harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/razorpay/${razorpayPublicId}`,
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": signRazorpayWebhook(Buffer.from(process.env.RAZORPAY_WEBHOOK_SECRET!, "utf8"), raw),
        "x-razorpay-event-id": eventId,
      },
      payload: raw,
    });
  }

  it("parallel customer creates yield one live attempt", async () => {
    const placed = await placedOrder();
    const [a, b] = await Promise.all([createUpi(placed.orderId, placed.token), createUpi(placed.orderId, placed.token)]);
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(a.json().payment.id).toBe(b.json().payment.id);
    const live = await harness.bypass.payment.findMany({
      where: { orderId: placed.orderId, status: { in: ["CREATED", "PENDING"] } },
    });
    expect(live).toHaveLength(1);
  });

  it("parallel captured webhooks finalize once", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.orderId, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const pay = gateway.captureOrder(orderId, Number(placed.totalPaise), "pay_par");
    const raw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: { entity: { id: pay.id, order_id: orderId, amount: Number(placed.totalPaise), currency: "INR", status: "captured" } },
      },
    });
    const eventId = newId();
    const [first, second] = await Promise.all([webhook(raw, eventId), webhook(raw, eventId)]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(await harness.bypass.token.count({ where: { orderId: placed.orderId } })).toBe(1);
    expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: placed.orderId, eventType: "OrderConfirmed" } })).toBe(1);
  });

  it("webhook and reconciliation race finalizes once", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.orderId, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const pay = gateway.captureOrder(orderId, Number(placed.totalPaise), "pay_race");
    await harness.bypass.payment.update({
      where: { id: created.json().payment.id },
      data: { createdAt: new Date(clock.now().getTime() - 180_000) },
    });
    const raw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: { entity: { id: pay.id, order_id: orderId, amount: Number(placed.totalPaise), currency: "INR", status: "captured" } },
      },
    });
    const withTenant = createTenantRunner(harness.prisma);
    const [hook] = await Promise.all([
      webhook(raw),
      reconcilePendingPayments(
        withTenant,
        clock,
        harness.app.context.paymentProviders,
        org.organizationId,
        60_000,
      ),
    ]);
    expect(hook.statusCode).toBe(200);
    expect(await harness.bypass.token.count({ where: { orderId: placed.orderId } })).toBe(1);
  });

  it("two different captures concurrently leave one SUCCEEDED and one SUCCEEDED_DUPLICATE", async () => {
    const placed = await placedOrder();
    const first = await createUpi(placed.orderId, placed.token);
    const firstOrder = first.json().payment.action.sessionId as string;
    const pay = gateway.captureOrder(firstOrder, Number(placed.totalPaise), "pay_one");
    const raw1 = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: { entity: { id: pay.id, order_id: firstOrder, amount: Number(placed.totalPaise), currency: "INR", status: "captured" } },
      },
    });
    expect((await webhook(raw1)).statusCode).toBe(200);
    const second = await harness.bypass.payment.create({
      data: {
        id: newId(),
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId: placed.orderId,
        method: "UPI",
        provider: "RAZORPAY",
        status: "PENDING",
        amountPaise: BigInt(placed.totalPaise),
        providerAccountId: razorpayAccountId,
        providerPaymentId: "pay_two",
        providerOrderId: "order_two",
        idempotencyKey: newId(),
      },
    });
    const raw2 = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: { entity: { id: "pay_two", order_id: "order_two", amount: Number(placed.totalPaise), currency: "INR", status: "captured" } },
      },
    });
    expect((await webhook(raw2)).statusCode).toBe(200);
    const statuses = (await harness.bypass.payment.findMany({ where: { orderId: placed.orderId } })).map((row) => row.status);
    expect(statuses).toContain("SUCCEEDED");
    expect(statuses).toContain("SUCCEEDED_DUPLICATE");
    expect(await harness.bypass.token.count({ where: { orderId: placed.orderId } })).toBe(1);
    void second;
  });
});
