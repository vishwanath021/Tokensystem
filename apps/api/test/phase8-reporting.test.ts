import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultLocationCapabilities } from "@tokensystem/shared";
import { FrozenClock } from "../src/lib/clock.js";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { newId } from "../src/lib/ids.js";
import { DEFAULT_RATE_LIMITS, MemoryRateLimiter } from "../src/infrastructure/rate-limit.js";
import { csvEscape, paiseToRupees } from "../src/modules/reporting/csv.js";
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

describe("Phase 8 reporting", () => {
  const clock = new FrozenClock(new Date("2026-09-12T04:30:00.000Z"));
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let cookie: string;
  let cashierCookie: string;
  let managerCookie: string;
  let deviceId: string;
  let keyHex: string;
  let catalogKey: string;
  let dosaKey: string;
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
        reportReadUser: { limit: 10_000, windowMs: 60_000 },
        reportExportUser: { limit: 10_000, windowMs: 60_000 },
      }),
    );
    org = await seedOrg(harness.bypass, "RepA");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    const cashier = await seedUser(harness.bypass, org, {
      role: "CASHIER",
      scopeType: "LOCATION",
      scopeId: org.locationId,
    });
    cashierCookie = (await login(harness.app, org.slug, cashier.email, cashier.password)).cookie!;
    const restaurantManager = await seedUser(harness.bypass, org, {
      role: "MANAGER",
      scopeType: "RESTAURANT",
      scopeId: org.restaurantId,
      email: `mgr@${org.slug}.example`,
    });
    managerCookie = (await login(harness.app, org.slug, restaurantManager.email, restaurantManager.password)).cookie!;
    const pairing = await staff("POST", "/devices/pairing-codes", {
      locationId: org.locationId,
      type: "KIOSK",
      name: "Report kiosk",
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
    accountId = account.json().id;
    await staff("PATCH", `/locations/${org.locationId}/settings`, { providerAccountId: accountId });
    const tax = await staff("POST", `/locations/${org.locationId}/tax-rates`, {
      code: `GST_${newId().slice(0, 6)}`,
      name: "GST",
      rateBps: 0,
      inclusive: true,
    });
    const menu = await staff("POST", `/locations/${org.locationId}/menus`, { name: "Report menu" });
    const category = await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/categories`, {
      name: "Tiffins",
    });
    await staff("POST", `/locations/${org.locationId}/categories/${category.json().id}/items`, {
      name: "Idli",
      basePricePaise: "8000",
      taxRateId: tax.json().id,
    });
    await staff("POST", `/locations/${org.locationId}/categories/${category.json().id}/items`, {
      name: "Dosa",
      basePricePaise: "9000",
      taxRateId: tax.json().id,
    });
    await staff("POST", `/locations/${org.locationId}/menus/${menu.json().id}/publish`, {});
    const items = (await staff("GET", `/locations/${org.locationId}/menu/published`)).json().menus[0].categories[0].items;
    catalogKey = items.find((item: { name: string }) => item.name === "Idli").catalogKey;
    dosaKey = items.find((item: { name: string }) => item.name === "Dosa").catalogKey;
  });

  afterAll(async () => {
    await closeTestApp(harness);
  });

  async function staff(method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) {
    return harness.app.inject({ method, url, headers: cookieHeader(cookie), ...(payload === undefined ? {} : { payload }) });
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

  async function kiosk(method: "GET" | "POST", url: string, payload?: unknown, extra: Record<string, string> = {}) {
    return harness.app.inject({
      method,
      url,
      headers: { ...deviceHeaders(method, url.split("?")[0]!, payload), ...extra },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  async function place(fulfillmentType: "DINE_IN" | "TAKEAWAY" = "DINE_IN", itemKey = catalogKey) {
    const draft = await kiosk("POST", "/orders/drafts", { fulfillmentType });
    const added = await kiosk(
      "POST",
      `/orders/${draft.json().order.id}/items`,
      { itemCatalogKey: itemKey, quantity: 1, expectedRevision: draft.json().order.revision },
      { "x-order-access": draft.json().orderAccessToken },
    );
    const placed = await kiosk(
      "POST",
      `/orders/${draft.json().order.id}/place`,
      {
        expectedRevision: added.json().order.revision,
        expectedTotalPaise: added.json().order.totalPaise,
        fulfillmentType,
      },
      { "x-order-access": draft.json().orderAccessToken, "idempotency-key": newId() },
    );
    return { order: placed.json().order, token: draft.json().orderAccessToken as string };
  }

  async function payUpi(orderId: string, token: string) {
    const created = await kiosk("POST", `/orders/${orderId}/payments`, { method: "UPI" }, { "x-order-access": token });
    const payment = created.json().payment;
    const rawBody = JSON.stringify({
      eventType: "payment.succeeded",
      providerPaymentId: (await harness.bypass.payment.findUnique({ where: { id: payment.id } }))?.providerPaymentId,
      status: "SUCCEEDED",
      amountPaise: payment.amountPaise,
    });
    await harness.app.inject({
      method: "POST",
      url: `/webhooks/payments/${(await harness.bypass.providerAccount.findUnique({ where: { id: accountId } }))!.publicId}`,
      headers: { "x-mock-signature": hmacSha256Hex(Buffer.from(process.env.MOCK_WHSEC_A!, "utf8"), rawBody) },
      payload: JSON.parse(rawBody),
    });
    return payment;
  }

  it("counts only normal successful paid orders and uses integer paise", async () => {
    const paid = await place("DINE_IN");
    await payUpi(paid.order.id, paid.token);
    const unpaid = await place("TAKEAWAY");
    expect(unpaid.order.status).toBe("AWAITING_PAYMENT");

    const cash = await place("TAKEAWAY");
    const cashPay = await kiosk("POST", `/orders/${cash.order.id}/payments`, { method: "CASH" }, { "x-order-access": cash.token });
    await staff("POST", `/locations/${org.locationId}/payments/${cashPay.json().payment.id}/confirm-cash`);

    const mismatch = await place();
    const mismatchPay = await kiosk("POST", `/orders/${mismatch.order.id}/payments`, { method: "UPI" }, { "x-order-access": mismatch.token });
    await harness.bypass.payment.update({
      where: { id: mismatchPay.json().payment.id },
      data: {
        status: "CAPTURED_MISMATCH",
        failureCode: "AMOUNT_MISMATCH",
        createdAt: clock.now(),
      },
    });

    const sales = await staff("GET", `/locations/${org.locationId}/reports/sales?fromDate=2026-09-12&toDate=2026-09-12`);
    expect(sales.statusCode).toBe(200);
    expect(sales.json().orderCount).toBeGreaterThanOrEqual(2);
    expect(Number(sales.json().grossSalesPaise) % 1).toBe(0);
    expect(sales.json().grossSalesPaise).not.toContain(".");

    const exceptions = await staff("GET", `/locations/${org.locationId}/reports/payment-exceptions?fromDate=2026-09-12&toDate=2026-09-12`);
    expect(exceptions.json().openNow.rows.some((row: { status: string }) => row.status === "CAPTURED_MISMATCH")).toBe(true);
    expect(exceptions.json().createdInRange.rows.some((row: { status: string }) => row.status === "CAPTURED_MISMATCH")).toBe(true);
    expect(sales.json().aggregation).toBe("sql");

    const items = await staff("GET", `/locations/${org.locationId}/reports/items?fromDate=2026-09-12&toDate=2026-09-12`);
    expect(items.json().rows[0].item).toBe("Idli");

    const modes = await staff("GET", `/locations/${org.locationId}/reports/service-modes?fromDate=2026-09-12&toDate=2026-09-12`);
    expect(modes.json().rows.some((row: { fulfillmentType: string }) => row.fulfillmentType === "DINE_IN")).toBe(true);

    const csv = await staff("GET", `/locations/${org.locationId}/reports/sales?fromDate=2026-09-12&toDate=2026-09-12&format=csv`);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain("grossRupees");
  });

  it("denies cashier reporting and sibling-location access", async () => {
    const cashier = await harness.app.inject({
      method: "GET",
      url: `/locations/${org.locationId}/reports/sales?preset=TODAY`,
      headers: cookieHeader(cashierCookie),
    });
    expect(cashier.statusCode).toBe(403);
    const sibling = await harness.app.inject({
      method: "GET",
      url: `/locations/${org.siblingLocationId}/reports/sales?preset=TODAY`,
      headers: cookieHeader(managerCookie),
    });
    expect(sibling.statusCode).toBe(404);
  });

  it("separates open exceptions from exceptions created in the selected range", async () => {
    const old = await place();
    const oldPay = await kiosk("POST", `/orders/${old.order.id}/payments`, { method: "UPI" }, { "x-order-access": old.token });
    await harness.bypass.payment.update({
      where: { id: oldPay.json().payment.id },
      data: { status: "CAPTURED_MISMATCH", failureCode: "AMOUNT_MISMATCH", createdAt: new Date("2026-08-01T00:00:00.000Z") },
    });
    const today = await place();
    const todayPay = await kiosk("POST", `/orders/${today.order.id}/payments`, { method: "UPI" }, { "x-order-access": today.token });
    await harness.bypass.payment.update({
      where: { id: todayPay.json().payment.id },
      data: { status: "CAPTURED_MISMATCH", failureCode: "AMOUNT_MISMATCH", createdAt: clock.now() },
    });
    const resolved = await place();
    const resolvedPay = await kiosk("POST", `/orders/${resolved.order.id}/payments`, { method: "UPI" }, { "x-order-access": resolved.token });
    await harness.bypass.payment.update({
      where: { id: resolvedPay.json().payment.id },
      data: { status: "FAILED", providerCreateStatus: "ATTACHED", createdAt: new Date("2026-08-15T00:00:00.000Z") },
    });
    const report = await staff("GET", `/locations/${org.locationId}/reports/payment-exceptions?fromDate=2026-09-12&toDate=2026-09-12`);
    const openIds = report.json().openNow.rows.map((row: { paymentId: string }) => row.paymentId);
    const rangeIds = report.json().createdInRange.rows.map((row: { paymentId: string }) => row.paymentId);
    expect(openIds).toContain(oldPay.json().payment.id);
    expect(rangeIds).not.toContain(oldPay.json().payment.id);
    expect(openIds).toContain(todayPay.json().payment.id);
    expect(rangeIds).toContain(todayPay.json().payment.id);
    expect(openIds).not.toContain(resolvedPay.json().payment.id);
    expect(rangeIds).not.toContain(resolvedPay.json().payment.id);
  });

  it("paginates item sales with a stable cursor", async () => {
    const dosa = await place("TAKEAWAY", dosaKey);
    await payUpi(dosa.order.id, dosa.token);
    const first = await staff("GET", `/locations/${org.locationId}/reports/items?fromDate=2026-09-12&toDate=2026-09-12&limit=1`);
    expect(first.json().aggregation).toBe("sql");
    expect(first.json().rows).toHaveLength(1);
    expect(first.json().nextCursor).toBeTruthy();
    const page2 = await staff(
      "GET",
      `/locations/${org.locationId}/reports/items?fromDate=2026-09-12&toDate=2026-09-12&limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`,
    );
    expect(page2.json().rows[0].item).not.toBe(first.json().rows[0].item);
  });

  it("escapes CSV injection and converts paise only at the boundary", () => {
    expect(csvEscape("=cmd")).toBe("'=cmd");
    expect(paiseToRupees(8000n)).toBe("80.00");
  });

  it("serves a tenant-scoped operations dashboard to managers, not cashiers", async () => {
    const ok = await staff("GET", `/locations/${org.locationId}/ops/dashboard`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().orders).toBeTruthy();
    const denied = await harness.app.inject({
      method: "GET",
      url: `/locations/${org.locationId}/ops/dashboard`,
      headers: cookieHeader(cashierCookie),
    });
    expect(denied.statusCode).toBe(403);
  });
});
