import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEVICE_WS_TICKET_TTL_MS,
  defaultLocationCapabilities,
  effectiveVoiceEnabled,
  selectNewReadyAnnouncements,
} from "@tokensystem/shared";
import type { FastifyRequest } from "fastify";
import { FrozenClock } from "../src/lib/clock.js";
import { newId } from "../src/lib/ids.js";
import { AppError } from "../src/lib/errors.js";
import { createTenantRunner } from "../src/infrastructure/tenant-tx.js";
import {
  kitchenRecoveryNextRetryAt,
  recoverUnprovisionedKitchenOrders,
} from "../src/infrastructure/kitchen-recovery.js";
import { DEFAULT_RATE_LIMITS, MemoryRateLimiter } from "../src/infrastructure/rate-limit.js";
import { COOKIE_NAME } from "../src/modules/identity/staff-auth.js";
import {
  authorizeKitchenSocket,
  authorizeTokenDisplay,
} from "../src/modules/kitchen/kitchen-routes.js";
import {
  buildTestApp,
  closeTestApp,
  cookieHeader,
  ensureMigrated,
  login,
  seedOrg,
  signPing,
} from "./helpers.js";

function walkDocs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      out.push(...walkDocs(full));
    } else if (name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

describe("Phase 5 focused remediation", () => {
  const clock = new FrozenClock(new Date("2026-09-12T10:00:00.000Z"));
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let cookie: string;
  let kitchenDeviceId: string;
  let kitchenKey: string;
  let displayDeviceId: string;
  let displayKey: string;
  let dosaId: string;

  beforeAll(async () => {
    ensureMigrated();
    harness = await buildTestApp(
      clock,
      new MemoryRateLimiter(clock, {
        ...DEFAULT_RATE_LIMITS,
        kitchenMutateUser: { limit: 10_000, windowMs: 60_000 },
        kitchenMutateLocation: { limit: 10_000, windowMs: 60_000 },
        deviceWsTicketIp: { limit: 10_000, windowMs: 60_000 },
        deviceWsTicketDevice: { limit: 10_000, windowMs: 60_000 },
      }),
    );
    org = await seedOrg(harness.bypass, "Rem5");
    cookie = (await login(harness.app, org.slug, org.ownerEmail, org.password)).cookie!;
    await harness.bypass.locationSettings.update({
      where: { locationId: org.locationId },
      data: {
        capabilities: {
          ...defaultLocationCapabilities(),
          tokenDisplayEnabled: true,
          voiceAnnouncementEnabled: true,
        },
      },
    });
    const stations = await staff("GET", `/locations/${org.locationId}/kitchen/stations`);
    dosaId = (
      await staff("POST", `/locations/${org.locationId}/kitchen/stations`, { code: "DOSA", name: "Dosa" })
    ).json().id;
    void stations;
    const kitchenPair = await staff("POST", "/devices/pairing-codes", {
      locationId: org.locationId,
      type: "KITCHEN_DISPLAY",
      name: "KDS ticket",
    });
    const kitchenRedeem = await harness.app.inject({
      method: "POST",
      url: "/devices/redeem",
      payload: { pairingCode: kitchenPair.json().pairingCode },
    });
    kitchenDeviceId = kitchenRedeem.json().deviceId;
    kitchenKey = kitchenRedeem.json().deviceSigningKey;
    await staff("PATCH", `/devices/${kitchenDeviceId}/station`, { stationId: dosaId });
    const displayPair = await staff("POST", "/devices/pairing-codes", {
      locationId: org.locationId,
      type: "TOKEN_DISPLAY",
      name: "TV ticket",
    });
    const displayRedeem = await harness.app.inject({
      method: "POST",
      url: "/devices/redeem",
      payload: { pairingCode: displayPair.json().pairingCode },
    });
    displayDeviceId = displayRedeem.json().deviceId;
    displayKey = displayRedeem.json().deviceSigningKey;
  });

  afterAll(async () => {
    await harness.bypass.outboxEvent.updateMany({
      where: { organizationId: org.organizationId, processedAt: null },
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

  function deviceHeaders(deviceId: string, keyHex: string, method: string, path: string, payload?: unknown) {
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

  async function issueTicket(deviceId: string, keyHex: string, purpose: "KITCHEN_WS" | "TOKEN_DISPLAY_WS") {
    const payload = { purpose };
    return harness.app.inject({
      method: "POST",
      url: "/devices/me/ws-ticket",
      headers: deviceHeaders(deviceId, keyHex, "POST", "/devices/me/ws-ticket", payload),
      payload,
    });
  }

  function wsRequest(path: string, extra: { origin?: string; cookie?: string } = {}): FastifyRequest {
    const headers: Record<string, string> = {};
    if (extra.origin) headers.origin = extra.origin;
    if (extra.cookie) headers.cookie = extra.cookie;
    return {
      url: path,
      method: "GET",
      headers,
      cookies: extra.cookie ? { [COOKIE_NAME]: extra.cookie.replace(/^[^=]+=/, "") } : {},
      rawBody: "",
    } as FastifyRequest;
  }

  describe("R1 device WebSocket tickets", () => {
    it("issues a kitchen ticket with valid HMAC and binds the device station", async () => {
      const issued = await issueTicket(kitchenDeviceId, kitchenKey, "KITCHEN_WS");
      expect(issued.statusCode).toBe(200);
      expect(issued.json().purpose).toBe("KITCHEN_WS");
      expect(issued.json().ticket).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      const stored = await harness.bypass.deviceWsTicket.findMany({
        where: { deviceId: kitchenDeviceId },
        orderBy: { createdAt: "desc" },
        take: 1,
      });
      expect(stored[0]?.ticketHash).not.toBe(issued.json().ticket);
      expect(stored[0]?.stationId).toBe(dosaId);
      const auth = await authorizeKitchenSocket(
        harness.app,
        wsRequest(`/ws/kitchen?locationId=${org.locationId}&ticket=${issued.json().ticket}`),
        org.locationId,
      );
      expect(auth.organizationId).toBe(org.organizationId);
      expect(auth.stationId).toBe(dosaId);
    });

    it("issues a token-display purpose ticket", async () => {
      const issued = await issueTicket(displayDeviceId, displayKey, "TOKEN_DISPLAY_WS");
      expect(issued.statusCode).toBe(200);
      expect(issued.json().purpose).toBe("TOKEN_DISPLAY_WS");
      const orgId = await authorizeTokenDisplay(
        harness.app,
        wsRequest(`/ws/token-display?locationId=${org.locationId}&ticket=${issued.json().ticket}`),
        org.locationId,
      );
      expect(orgId).toBe(org.organizationId);
    });

    it("rejects invalid HMAC, revoked devices, expired tickets, and reuse", async () => {
      const bad = await harness.app.inject({
        method: "POST",
        url: "/devices/me/ws-ticket",
        headers: {
          ...deviceHeaders(kitchenDeviceId, kitchenKey, "POST", "/devices/me/ws-ticket", { purpose: "KITCHEN_WS" }),
          "x-device-sign": "aa".repeat(32),
        },
        payload: { purpose: "KITCHEN_WS" },
      });
      expect(bad.statusCode).toBe(401);

      const ephemeral = await staff("POST", "/devices/pairing-codes", {
        locationId: org.locationId,
        type: "KITCHEN_DISPLAY",
        name: "revoke me",
      });
      const redeemed = await harness.app.inject({
        method: "POST",
        url: "/devices/redeem",
        payload: { pairingCode: ephemeral.json().pairingCode },
      });
      await staff("POST", `/devices/${redeemed.json().deviceId}/revoke`, {});
      const revoked = await issueTicket(redeemed.json().deviceId, redeemed.json().deviceSigningKey, "KITCHEN_WS");
      expect(revoked.statusCode).toBe(401);

      const issued = await issueTicket(kitchenDeviceId, kitchenKey, "KITCHEN_WS");
      expect(issued.statusCode).toBe(200);
      clock.set(new Date(clock.now().getTime() + DEVICE_WS_TICKET_TTL_MS + 1000));
      await expect(
        authorizeKitchenSocket(
          harness.app,
          wsRequest(`/ws/kitchen?locationId=${org.locationId}&ticket=${issued.json().ticket}`),
          org.locationId,
        ),
      ).rejects.toBeInstanceOf(AppError);

      const fresh = await issueTicket(kitchenDeviceId, kitchenKey, "KITCHEN_WS");
      await authorizeKitchenSocket(
        harness.app,
        wsRequest(`/ws/kitchen?locationId=${org.locationId}&ticket=${fresh.json().ticket}`),
        org.locationId,
      );
      await expect(
        authorizeKitchenSocket(
          harness.app,
          wsRequest(`/ws/kitchen?locationId=${org.locationId}&ticket=${fresh.json().ticket}`),
          org.locationId,
        ),
      ).rejects.toMatchObject({ httpStatus: 401 });
    });

    it("rejects cross-purpose, cross-location, HMAC query auth, and disallowed Origin", async () => {
      const kitchenTicket = await issueTicket(kitchenDeviceId, kitchenKey, "KITCHEN_WS");
      const displayTicket = await issueTicket(displayDeviceId, displayKey, "TOKEN_DISPLAY_WS");
      await expect(
        authorizeTokenDisplay(
          harness.app,
          wsRequest(`/ws/token-display?locationId=${org.locationId}&ticket=${kitchenTicket.json().ticket}`),
          org.locationId,
        ),
      ).rejects.toMatchObject({ httpStatus: 403 });
      await expect(
        authorizeKitchenSocket(
          harness.app,
          wsRequest(`/ws/kitchen?locationId=${org.locationId}&ticket=${displayTicket.json().ticket}`),
          org.locationId,
        ),
      ).rejects.toMatchObject({ httpStatus: 403 });

      const locTicket = await issueTicket(kitchenDeviceId, kitchenKey, "KITCHEN_WS");
      await expect(
        authorizeKitchenSocket(
          harness.app,
          wsRequest(`/ws/kitchen?locationId=${org.siblingLocationId}&ticket=${locTicket.json().ticket}`),
          org.siblingLocationId,
        ),
      ).rejects.toMatchObject({ httpStatus: 403 });

      const signed = deviceHeaders(kitchenDeviceId, kitchenKey, "GET", "/ws/kitchen");
      await expect(
        authorizeKitchenSocket(
          harness.app,
          wsRequest(
            `/ws/kitchen?locationId=${org.locationId}&x-device-id=${signed["x-device-id"]}&x-device-ts=${signed["x-device-ts"]}&x-device-sign=${signed["x-device-sign"]}`,
          ),
          org.locationId,
        ),
      ).rejects.toMatchObject({ httpStatus: 401, message: expect.stringMatching(/HMAC query/i) });

      await expect(
        authorizeKitchenSocket(
          harness.app,
          wsRequest(`/ws/kitchen?locationId=${org.locationId}`, { origin: "https://evil.example" }),
          org.locationId,
        ),
      ).rejects.toMatchObject({ httpStatus: 403 });

      const staffOk = await authorizeKitchenSocket(
        harness.app,
        wsRequest(`/ws/kitchen?locationId=${org.locationId}`, {
          origin: "http://localhost:5175",
          cookie: `${cookie}`,
        }),
        org.locationId,
      );
      expect(staffOk.organizationId).toBe(org.organizationId);
      expect(staffOk.stationId).toBeNull();
    });
  });

  describe("R2 recovery starvation", () => {
    it("pages past >100 configuration failures and keeps payment/token intact", async () => {
      await harness.bypass.kitchenStation.updateMany({
        where: { locationId: org.siblingLocationId },
        data: { isActive: false, isDefault: false },
      });
      const base = new Date("2026-09-12T08:00:00.000Z");
      const broken: Array<{ id: string }> = [];
      const orders = [];
      const payments = [];
      const tokens = [];
      const items = [];
      for (let i = 0; i < 101; i += 1) {
        const orderId = newId();
        broken.push({ id: orderId });
        orders.push({
          id: orderId,
          organizationId: org.organizationId,
          restaurantId: org.siblingRestaurantId,
          locationId: org.siblingLocationId,
          orderNumber: `STARVE-${i}`,
          channel: "KIOSK",
          fulfillmentType: "DINE_IN",
          status: "CONFIRMED",
          totalPaise: 8000n,
          pricedTotalPaise: 8000n,
          orderingSessionId: newId(),
          confirmedAt: new Date(base.getTime() + i * 1000),
          placedAt: new Date(base.getTime() + i * 1000),
        });
        payments.push({
          id: newId(),
          organizationId: org.organizationId,
          restaurantId: org.siblingRestaurantId,
          locationId: org.siblingLocationId,
          orderId,
          method: "UPI",
          provider: "MOCK_UPI",
          status: "SUCCEEDED",
          amountPaise: 8000n,
          idempotencyKey: `starve-pay-${orderId}`,
        });
        tokens.push({
          id: newId(),
          organizationId: org.organizationId,
          restaurantId: org.siblingRestaurantId,
          locationId: org.siblingLocationId,
          orderId,
          tokenNumber: i + 1,
          periodKey: "REMEDY-SIB",
          allocatedAt: new Date(base.getTime() + i * 1000),
        });
        items.push({
          id: newId(),
          organizationId: org.organizationId,
          restaurantId: org.siblingRestaurantId,
          locationId: org.siblingLocationId,
          orderId,
          menuItemId: newId(),
          itemCatalogKey: newId(),
          nameSnapshot: "Idli",
          quantity: 1,
          unitPricePaise: 8000n,
          taxPaise: 0n,
          lineTotalPaise: 8000n,
        });
      }
      const validId = newId();
      orders.push({
        id: validId,
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderNumber: "STARVE-VALID",
        channel: "KIOSK",
        fulfillmentType: "DINE_IN",
        status: "CONFIRMED",
        totalPaise: 8000n,
        pricedTotalPaise: 8000n,
        orderingSessionId: newId(),
        confirmedAt: new Date(base.getTime() + 200_000),
        placedAt: new Date(base.getTime() + 200_000),
      });
      payments.push({
        id: newId(),
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId: validId,
        method: "UPI",
        provider: "MOCK_UPI",
        status: "SUCCEEDED",
        amountPaise: 8000n,
        idempotencyKey: `starve-pay-${validId}`,
      });
      tokens.push({
        id: newId(),
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId: validId,
        tokenNumber: 1,
        periodKey: "REMEDY-PRI",
        allocatedAt: new Date(base.getTime() + 200_000),
      });
      items.push({
        id: newId(),
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId: validId,
        menuItemId: newId(),
        itemCatalogKey: newId(),
        nameSnapshot: "Coffee",
        quantity: 1,
        unitPricePaise: 8000n,
        taxPaise: 0n,
        lineTotalPaise: 8000n,
      });
      await harness.bypass.order.createMany({ data: orders });
      await harness.bypass.payment.createMany({ data: payments });
      await harness.bypass.token.createMany({ data: tokens });
      await harness.bypass.orderItem.createMany({ data: items });

      const first = await recoverUnprovisionedKitchenOrders(
        harness.prisma,
        createTenantRunner(harness.prisma),
        clock,
        "0 seconds",
      );
      expect(first).toBeGreaterThanOrEqual(1);
      expect(await harness.bypass.kitchenProvisioning.count({ where: { orderId: validId } })).toBe(1);
      expect(await harness.bypass.kitchenTask.count({ where: { orderId: validId } })).toBeGreaterThanOrEqual(1);
      const failedOrder = broken[0]!.id;
      expect(await harness.bypass.kitchenProvisioning.count({ where: { orderId: failedOrder } })).toBe(0);
      const payment = await harness.bypass.payment.findFirst({ where: { orderId: failedOrder } });
      const token = await harness.bypass.token.findFirst({ where: { orderId: failedOrder } });
      expect(payment?.status).toBe("SUCCEEDED");
      expect(token?.tokenNumber).toBe(1);
      const failure = await harness.bypass.kitchenProvisioningFailure.findFirst({
        where: { orderId: failedOrder },
      });
      expect(failure?.lastErrorCode).toBe("DEFAULT_STATION_REQUIRED");
      expect(failure?.attemptCount).toBe(1);

      await recoverUnprovisionedKitchenOrders(
        harness.prisma,
        createTenantRunner(harness.prisma),
        clock,
        "0 seconds",
      );
      const still = await harness.bypass.kitchenProvisioningFailure.findFirst({
        where: { orderId: failedOrder },
      });
      expect(still?.attemptCount).toBe(1);
      expect(still?.nextRetryAt.getTime()).toBe(kitchenRecoveryNextRetryAt(1, clock.now()).getTime());

      await harness.bypass.kitchenStation.updateMany({
        where: { locationId: org.siblingLocationId, code: "MAIN" },
        data: { isActive: true, isDefault: true },
      });
      clock.set(new Date(clock.now().getTime() + 31_000));
      const repaired = await recoverUnprovisionedKitchenOrders(
        harness.prisma,
        createTenantRunner(harness.prisma),
        clock,
        "0 seconds",
      );
      expect(repaired).toBeGreaterThanOrEqual(1);
      expect(await harness.bypass.kitchenProvisioning.count({ where: { orderId: failedOrder } })).toBe(1);
      const tasks = await harness.bypass.kitchenTask.count({ where: { orderId: failedOrder } });
      await recoverUnprovisionedKitchenOrders(
        harness.prisma,
        createTenantRunner(harness.prisma),
        clock,
        "0 seconds",
      );
      expect(await harness.bypass.kitchenTask.count({ where: { orderId: failedOrder } })).toBe(tasks);
      expect(await harness.bypass.payment.findFirst({ where: { orderId: failedOrder } })).toMatchObject({
        status: "SUCCEEDED",
      });
    }, 60_000);
  });

  describe("R4 voice capability and R5 HMAC rawBody", () => {
    it("requires server flag AND local toggle, and does not re-announce on hydrate", () => {
      expect(effectiveVoiceEnabled(false, true)).toBe(false);
      expect(effectiveVoiceEnabled(true, false)).toBe(false);
      expect(effectiveVoiceEnabled(true, true)).toBe(true);
      const hydrate = selectNewReadyAnnouncements({
        voiceEnabled: effectiveVoiceEnabled(true, true),
        incomingReadyTokenNumbers: [7],
        previouslySeenReady: new Set(),
        announced: new Set(),
        hydrateOnly: true,
      });
      expect(hydrate.announce).toEqual([]);
      const live = selectNewReadyAnnouncements({
        voiceEnabled: effectiveVoiceEnabled(true, true),
        incomingReadyTokenNumbers: [8],
        previouslySeenReady: new Set(),
        announced: new Set(),
        hydrateOnly: false,
      });
      expect(live.announce).toEqual([8]);
      const blocked = selectNewReadyAnnouncements({
        voiceEnabled: effectiveVoiceEnabled(false, true),
        incomingReadyTokenNumbers: [9],
        previouslySeenReady: new Set(),
        announced: new Set(),
        hydrateOnly: false,
      });
      expect(blocked.announce).toEqual([]);
    });

    it("exposes only the safe voice flag on token-display GET", async () => {
      const display = await harness.app.inject({
        method: "GET",
        url: `/locations/${org.locationId}/token-display`,
        headers: deviceHeaders(
          displayDeviceId,
          displayKey,
          "GET",
          `/locations/${org.locationId}/token-display`,
        ),
      });
      expect(display.statusCode).toBe(200);
      expect(display.json().voiceAnnouncementEnabled).toBe(true);
      const raw = JSON.stringify(display.json());
      expect(raw).not.toMatch(/cashEnabled|providerAccountId|secretRef|voiceLocale|draftOrderTtl/i);
    });

    it("hashes kitchen HMAC mutations from request.rawBody", async () => {
      const payload = { purpose: "KITCHEN_WS" };
      const emptySign = await harness.app.inject({
        method: "POST",
        url: "/devices/me/ws-ticket",
        headers: deviceHeaders(kitchenDeviceId, kitchenKey, "POST", "/devices/me/ws-ticket"),
        payload,
      });
      expect(emptySign.statusCode).toBe(401);
      const ok = await issueTicket(kitchenDeviceId, kitchenKey, "KITCHEN_WS");
      expect(ok.statusCode).toBe(200);
    });
  });

  describe("R3 active documentation", () => {
    it("does not instruct an active second kitchen writer inside finalize", () => {
      const repoRoot = join(process.cwd(), "..", "..");
      const context = readFileSync(join(repoRoot, "docs/implementation-context.md"), "utf8");
      expect(context).toMatch(/does \*\*not\*\* create kitchen tasks|does \*\*not\*\* insert kitchen tasks/);
      expect(context).toMatch(/KitchenProvisioningService/);
      expect(context).toMatch(/QUEUED/);
      const docsRoot = join(repoRoot, "docs");
      const offenders: string[] = [];
      for (const file of walkDocs(docsRoot)) {
        const text = readFileSync(file, "utf8");
        const relative = file.replace(repoRoot + "/", "");
        if (relative.startsWith("docs/adr/") && !relative.endsWith("0018-kitchen-provisioning-downstream.md")) {
          continue;
        }
        const instructsFinalizeWriter =
          /createRequiredTasks.*only from finalize|Kitchen\.createRequiredTasks, called only from `PaymentFinalizationService`|creates kitchen tasks\. Used by webhook/i.test(
            text,
          );
        const unmarked =
          instructsFinalizeWriter && !/Superseded by Phase 4\/5/i.test(text) && !/does \*\*not\*\* (create|insert) kitchen tasks/i.test(text);
        if (unmarked) offenders.push(relative);
      }
      expect(offenders).toEqual([]);
    });
  });
});
