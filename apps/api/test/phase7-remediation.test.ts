import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultLocationCapabilities } from "@tokensystem/shared";
import { FrozenClock } from "../src/lib/clock.js";
import { createLogger } from "../src/lib/logger.js";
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

describe("Phase 7 focused remediation", () => {
  const clock = new FrozenClock(new Date("2026-09-12T20:00:00.000Z"));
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
  let mockPublicId: string;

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
    org = await seedOrg(harness.bypass, "R7rA");
    orgB = await seedOrg(harness.bypass, "R7rB");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    cookieB = (await login(harness.app, orgB.slug, orgB.ownerEmail, orgB.password)).cookie!;
    const pairing = await staff("POST", "/devices/pairing-codes", {
      locationId: org.locationId,
      type: "KIOSK",
      name: "R7 rem",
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
      externalMerchantId: `r7a-${newId().slice(0, 8)}`,
      secretRef: "env:RAZORPAY_KEY_SECRET",
      publicCredentialRef: "env:RAZORPAY_KEY_ID",
      webhookSecretRef: "env:RAZORPAY_WEBHOOK_SECRET",
    });
    razorpayAccountId = account.json().id;
    razorpayPublicId = account.json().publicId;
    await staff("PATCH", `/locations/${org.locationId}/settings`, {
      providerAccountId: razorpayAccountId,
      capabilities: { ...defaultLocationCapabilities(), mobileOrderingEnabled: true, upiEnabled: true, cashEnabled: true },
    });
    mockPublicId = (
      await staff("POST", "/provider-accounts", {
        provider: "MOCK_UPI",
        externalMerchantId: `r7m-${newId().slice(0, 8)}`,
        secretRef: "env:MOCK_WHSEC_A",
      })
    ).json().publicId;
    const tax = await staff("POST", `/locations/${org.locationId}/tax-rates`, {
      code: `GST_${newId().slice(0, 6)}`,
      name: "GST",
      rateBps: 0,
      inclusive: true,
    });
    const menu = await staff("POST", `/locations/${org.locationId}/menus`, { name: "R7 rem" });
    const category = await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/categories`, {
      name: "Tiffins",
    });
    await staff("POST", `/locations/${org.locationId}/categories/${category.json().id}/items`, {
      name: "Idli",
      basePricePaise: "5000",
      taxRateId: tax.json().id,
    });
    await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/publish`, {});
    catalogKey = (await staff("GET", `/locations/${org.locationId}/menu/published`)).json().menus[0].categories[0].items[0]
      .catalogKey;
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
    return harness.app.inject({
      method: "POST",
      url: `/orders/${orderId}/payments`,
      headers: { ...deviceHeaders("POST", `/orders/${orderId}/payments`, { method: "UPI" }), "x-order-access": token },
      payload: { method: "UPI" },
    });
  }

  async function postWebhook(raw: string, publicId: string, secret: string, eventId = newId()) {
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

  async function barePayment(input: {
    organizationId: string;
    restaurantId: string;
    locationId: string;
    providerAccountId: string;
    providerOrderId: string;
    providerPaymentId: string;
    status?: string;
  }) {
    const order = await harness.bypass.order.create({
      data: {
        id: newId(),
        organizationId: input.organizationId,
        restaurantId: input.restaurantId,
        locationId: input.locationId,
        channel: "KIOSK",
        status: "AWAITING_PAYMENT",
        orderingSessionId: newId(),
        totalPaise: 5000n,
      },
    });
    return harness.bypass.payment.create({
      data: {
        id: newId(),
        organizationId: input.organizationId,
        restaurantId: input.restaurantId,
        locationId: input.locationId,
        orderId: order.id,
        method: "UPI",
        provider: "RAZORPAY",
        status: input.status ?? "PENDING",
        amountPaise: 5000n,
        providerAccountId: input.providerAccountId,
        providerOrderId: input.providerOrderId,
        providerPaymentId: input.providerPaymentId,
        idempotencyKey: newId(),
      },
    });
  }

  it("R1 keeps provider HTTP outside the tenant transaction and continues after A fails", async () => {
    const first = await placedOrder();
    const second = await placedOrder();
    const payA = await createUpi(first.order.id, first.token);
    const payB = await createUpi(second.order.id, second.token);
    const orderB = payB.json().payment.action.sessionId as string;
    gateway.captureOrder(orderB, Number(second.order.totalPaise), "pay_r1b");
    await harness.bypass.payment.update({
      where: { id: payA.json().payment.id },
      data: { createdAt: new Date(clock.now().getTime() - 180_000) },
    });
    await harness.bypass.payment.update({
      where: { id: payB.json().payment.id },
      data: { createdAt: new Date(clock.now().getTime() - 170_000) },
    });
    const withTenant = createTenantRunner(harness.prisma);
    let open = 0;
    const tracking = async (organizationId: string, fn: Parameters<typeof withTenant>[1]) => {
      open += 1;
      try {
        return await withTenant(organizationId, fn);
      } finally {
        open -= 1;
      }
    };
    const held: number[] = [];
    gateway.onRequest = (input) => {
      if (input.method === "GET") held.push(open);
    };
    gateway.timeoutNext = true;
    await reconcilePendingPayments(tracking, clock, harness.app.context.paymentProviders, org.organizationId, 60_000);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((n) => n === 0)).toBe(true);
    expect(await harness.bypass.token.count({ where: { orderId: first.order.id } })).toBe(0);
    expect(await harness.bypass.token.count({ where: { orderId: second.order.id } })).toBe(1);
    gateway.onRequest = null;
  });

  it("R1 webhook between TX1 and TX2 does not duplicate token", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const pay = gateway.captureOrder(orderId, Number(placed.order.totalPaise), "pay_r1race");
    await harness.bypass.payment.update({
      where: { id: created.json().payment.id },
      data: { createdAt: new Date(clock.now().getTime() - 180_000) },
    });
    const raw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: pay.id,
            order_id: orderId,
            amount: Number(placed.order.totalPaise),
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    gateway.delayMs = 80;
    const withTenant = createTenantRunner(harness.prisma);
    const recon = reconcilePendingPayments(
      withTenant,
      clock,
      harness.app.context.paymentProviders,
      org.organizationId,
      60_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await postWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!)).statusCode).toBe(200);
    await recon;
    gateway.delayMs = 0;
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: placed.order.id, eventType: "OrderConfirmed" } })).toBe(1);
  });

  it("R2 requires a Razorpay webhook secret and rejects the API key HMAC", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const raw = JSON.stringify({
      event: "payment.authorized",
      payload: {
        payment: { entity: { id: "pay_r2", order_id: orderId, amount: Number(placed.order.totalPaise), currency: "INR", status: "authorized" } },
      },
    });
    const withKey = await postWebhook(raw, razorpayPublicId, process.env.RAZORPAY_KEY_SECRET!);
    expect(withKey.statusCode).toBe(401);
    const before = await harness.bypass.inboxEvent.count({ where: { providerAccountId: razorpayAccountId } });
    await harness.bypass.providerAccount.update({
      where: { id: razorpayAccountId },
      data: { webhookSecretRef: null },
    });
    try {
      const missing = await postWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!);
      expect(missing.statusCode).toBe(502);
      expect(missing.json().error.code).toBe("PAYMENT_PROVIDER_CONFIGURATION_INVALID");
      expect(await harness.bypass.inboxEvent.count({ where: { providerAccountId: razorpayAccountId } })).toBe(before);
    } finally {
      await harness.bypass.providerAccount.update({
        where: { id: razorpayAccountId },
        data: { webhookSecretRef: "env:RAZORPAY_WEBHOOK_SECRET" },
      });
    }
    const ok = await postWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!);
    expect(ok.statusCode).toBe(200);
    const mockBody = JSON.stringify({
      eventId: newId(),
      providerPaymentId: "mockpay_r2",
      status: "FAILED",
      amountPaise: "1",
      eventType: "payment.failed",
    });
    const mockHook = await harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/${mockPublicId}`,
      headers: {
        "content-type": "application/json",
        "x-mock-signature": (await import("../src/lib/crypto.js")).hmacSha256Hex(
          Buffer.from(process.env.MOCK_WHSEC_A!, "utf8"),
          mockBody,
        ),
      },
      payload: mockBody,
    });
    expect([200, 409]).toContain(mockHook.statusCode);
  });

  it("R3 marks create UNCERTAIN and recovers the orphan provider order without a second POST", async () => {
    const placed = await placedOrder();
    gateway.timeoutAfterCreate = true;
    const first = await createUpi(placed.order.id, placed.token);
    expect(first.statusCode).toBe(200);
    expect(first.json().payment.providerCreateStatus).toBe("UNCERTAIN");
    expect(first.json().payment.instruction).toMatch(/Checking payment setup/);
    expect(first.json().payment.action).toBeNull();
    const posts = gateway.createPostCount;
    const retry = await createUpi(placed.order.id, placed.token);
    expect(retry.statusCode).toBe(200);
    expect(gateway.createPostCount).toBe(posts);
    expect(retry.json().payment.providerCreateStatus).toBe("ATTACHED");
    expect(retry.json().payment.action.sessionId).toMatch(/^order_mem_/);
    const live = await harness.bypass.payment.findMany({
      where: { orderId: placed.order.id, status: { in: ["CREATED", "PENDING"] } },
    });
    expect(live).toHaveLength(1);
    const order = await harness.bypass.order.findUnique({ where: { id: placed.order.id } });
    expect(order?.status).toBe("AWAITING_PAYMENT");
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(0);
    const watch = await staff("GET", `/locations/${org.locationId}/payments/provider-create-watch`);
    expect(watch.statusCode).toBe(200);
    expect(JSON.stringify(watch.json())).not.toContain(process.env.RAZORPAY_KEY_SECRET);
    const raw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_r3",
            order_id: retry.json().payment.action.sessionId,
            amount: Number(placed.order.totalPaise),
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    gateway.captureOrder(retry.json().payment.action.sessionId, Number(placed.order.totalPaise), "pay_r3");
    expect((await postWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!)).statusCode).toBe(200);
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
  });

  it("R3 keeps UNCERTAIN when lookup cannot resolve inside the safety window", async () => {
    const placed = await placedOrder();
    gateway.timeoutNext = true;
    const first = await createUpi(placed.order.id, placed.token);
    expect(first.json().payment.providerCreateStatus).toBe("UNCERTAIN");
    const posts = gateway.createPostCount;
    const retry = await createUpi(placed.order.id, placed.token);
    expect(retry.json().payment.providerCreateStatus).toBe("UNCERTAIN");
    expect(gateway.createPostCount).toBe(posts);
    expect(await harness.bypass.payment.count({ where: { orderId: placed.order.id } })).toBe(1);
  });

  it("R4 binds DEFINER lookup to organization id", async () => {
    const rows = await harness.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM app.lookup_provider_account_by_id(${orgB.organizationId}::uuid, ${razorpayAccountId}::uuid)
    `;
    expect(rows).toHaveLength(0);
    const own = await harness.prisma.$queryRaw<Array<{ id: string; secret_ref: string }>>`
      SELECT id, secret_ref FROM app.lookup_provider_account_by_id(${org.organizationId}::uuid, ${razorpayAccountId}::uuid)
    `;
    expect(own[0]?.id).toBe(razorpayAccountId);
    const listed = await staff("GET", "/provider-accounts");
    expect(JSON.stringify(listed.json())).not.toContain("razorpay-test-key-secret");
    expect(JSON.stringify(listed.json())).not.toContain("razorpay-test-webhook-secret");
    const foreign = await harness.app.inject({
      method: "GET",
      url: `/provider-accounts/by-public-id/${razorpayPublicId}`,
      headers: cookieHeader(cookieB),
    });
    expect(foreign.statusCode).toBe(404);
    const arity = await harness.prisma.$queryRaw<Array<{ pronargs: number }>>`
      SELECT p.pronargs
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'app' AND p.proname = 'lookup_provider_account_by_id'
    `;
    expect(arity.every((row) => row.pronargs === 2)).toBe(true);
  });

  it("R5 accepts the same Razorpay event id independently per account", async () => {
    const second = await staff("POST", "/provider-accounts", {
      provider: "RAZORPAY",
      environment: "TEST",
      locationId: org.siblingLocationId,
      externalMerchantId: `r7b-${newId().slice(0, 8)}`,
      secretRef: "env:RAZORPAY_KEY_SECRET",
      publicCredentialRef: "env:RAZORPAY_KEY_ID",
      webhookSecretRef: "env:RAZORPAY_WEBHOOK_SECRET_B",
    });
    expect(second.statusCode).toBe(200);
    const accountBId = second.json().id as string;
    const publicB = second.json().publicId as string;
    await barePayment({
      organizationId: org.organizationId,
      restaurantId: org.restaurantId,
      locationId: org.locationId,
      providerAccountId: razorpayAccountId,
      providerOrderId: "order_evt_a",
      providerPaymentId: "pay_evt_a",
    });
    await barePayment({
      organizationId: org.organizationId,
      restaurantId: org.siblingRestaurantId,
      locationId: org.siblingLocationId,
      providerAccountId: accountBId,
      providerOrderId: "order_evt_b",
      providerPaymentId: "pay_evt_b",
    });
    const eventId = `evt-shared-${newId()}`;
    const rawA = JSON.stringify({
      event: "payment.authorized",
      payload: { payment: { entity: { id: "pay_evt_a", order_id: "order_evt_a", amount: 5000, currency: "INR", status: "authorized" } } },
    });
    const rawB = JSON.stringify({
      event: "payment.authorized",
      payload: { payment: { entity: { id: "pay_evt_b", order_id: "order_evt_b", amount: 5000, currency: "INR", status: "authorized" } } },
    });
    const a1 = await postWebhook(rawA, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!, eventId);
    const b1 = await postWebhook(rawB, publicB, process.env.RAZORPAY_WEBHOOK_SECRET_B!, eventId);
    expect(a1.statusCode).toBe(200);
    expect(b1.statusCode).toBe(200);
    expect(a1.json().duplicate).not.toBe(true);
    expect(b1.json().duplicate).not.toBe(true);
    const rows = await harness.bypass.inboxEvent.findMany({ where: { providerEventId: eventId } });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.providerAccountId).sort()).toEqual([accountBId, razorpayAccountId].sort());
    expect((await postWebhook(rawA, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!, eventId)).json().duplicate).toBe(true);
    expect((await postWebhook(rawB, publicB, process.env.RAZORPAY_WEBHOOK_SECRET_B!, eventId)).json().duplicate).toBe(true);
  });

  it("R6 requires captured evidence on order.paid and lets reconciliation finalize later", async () => {
    const placed = await placedOrder();
    const created = await createUpi(placed.order.id, placed.token);
    const orderId = created.json().payment.action.sessionId as string;
    const raw = JSON.stringify({
      event: "order.paid",
      payload: {
        payment: {
          entity: {
            id: "pay_r6",
            order_id: orderId,
            amount: Number(placed.order.totalPaise),
            currency: "INR",
            status: "authorized",
          },
        },
      },
    });
    expect((await postWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!)).statusCode).toBe(200);
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(0);
    expect((await harness.bypass.order.findUnique({ where: { id: placed.order.id } }))?.status).toBe("AWAITING_PAYMENT");
    gateway.captureOrder(orderId, Number(placed.order.totalPaise), "pay_r6");
    await harness.bypass.payment.update({
      where: { id: created.json().payment.id },
      data: { createdAt: new Date(clock.now().getTime() - 180_000) },
    });
    await reconcilePendingPayments(
      createTenantRunner(harness.prisma),
      clock,
      harness.app.context.paymentProviders,
      org.organizationId,
      60_000,
    );
    expect(await harness.bypass.token.count({ where: { orderId: placed.order.id } })).toBe(1);
    const captured = JSON.stringify({
      event: "order.paid",
      payload: {
        payment: {
          entity: {
            id: "pay_r6b",
            order_id: orderId,
            amount: Number(placed.order.totalPaise),
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    expect((await postWebhook(captured, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!)).statusCode).toBe(200);
    expect(await harness.bypass.outboxEvent.count({ where: { aggregateId: placed.order.id, eventType: "OrderConfirmed" } })).toBe(1);
  });

  it("R7 fails safe on ambiguous provider identity", async () => {
    const sharedOrder = `order_amb_${newId().slice(0, 8)}`;
    const a = await barePayment({
      organizationId: org.organizationId,
      restaurantId: org.restaurantId,
      locationId: org.locationId,
      providerAccountId: razorpayAccountId,
      providerOrderId: sharedOrder,
      providerPaymentId: "pay_amb_1",
    });
    const b = await barePayment({
      organizationId: org.organizationId,
      restaurantId: org.restaurantId,
      locationId: org.locationId,
      providerAccountId: razorpayAccountId,
      providerOrderId: sharedOrder,
      providerPaymentId: "pay_amb_2",
    });
    const raw = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: { entity: { id: "pay_amb_x", order_id: sharedOrder, amount: 5000, currency: "INR", status: "captured" } },
      },
    });
    const hook = await postWebhook(raw, razorpayPublicId, process.env.RAZORPAY_WEBHOOK_SECRET!);
    expect(hook.statusCode).toBe(409);
    expect(hook.json().error.code).toBe("PAYMENT_PROVIDER_IDENTITY_AMBIGUOUS");
    expect((await harness.bypass.order.findUnique({ where: { id: a.orderId } }))?.status).toBe("AWAITING_PAYMENT");
    expect((await harness.bypass.order.findUnique({ where: { id: b.orderId } }))?.status).toBe("AWAITING_PAYMENT");
    expect(await harness.bypass.token.count({ where: { orderId: { in: [a.orderId, b.orderId] } } })).toBe(0);
    const inbox = await harness.bypass.inboxEvent.findFirst({
      where: { providerAccountId: razorpayAccountId, processingError: { not: null } },
      orderBy: { receivedAt: "desc" },
    });
    expect(inbox?.processedAt).toBeNull();
    expect(inbox?.processingError).toBeTruthy();
  });

  it("R8 redacts secret fields from serialized logger output", async () => {
    let captured = "";
    const dest = new Writable({
      write(chunk, _enc, cb) {
        captured += String(chunk);
        cb();
      },
    });
    const logger = createLogger({ ...testConfig(), LOG_LEVEL: "info" }, dest);
    logger.info(
      {
        secret: "s3cret-value",
        secretRef: "env:RAZORPAY_KEY_SECRET",
        keySecret: "razorpay-test-key-secret",
        webhookSecret: "razorpay-test-webhook-secret",
        authorization: "Basic abc",
        "x-razorpay-signature": "deadbeef",
      },
      "probe",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(captured).not.toContain("s3cret-value");
    expect(captured).not.toContain("razorpay-test-key-secret");
    expect(captured).not.toContain("razorpay-test-webhook-secret");
    expect(captured).not.toContain("Basic abc");
    expect(captured).not.toContain("deadbeef");
    expect(captured).toContain("[redacted]");
  });
});
