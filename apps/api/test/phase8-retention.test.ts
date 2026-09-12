import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FrozenClock } from "../src/lib/clock.js";
import { newId } from "../src/lib/ids.js";
import { runRetentionCleanup } from "../src/infrastructure/retention.js";
import {
  createRetentionScheduler,
  resolveRetentionCleanupIntervalMs,
} from "../src/infrastructure/retention-schedule.js";
import { buildTestApp, closeTestApp, ensureMigrated, seedOrg } from "./helpers.js";
import { DEFAULT_RETENTION_CLEANUP_INTERVAL_MS } from "@tokensystem/shared";

describe("Phase 8 retention", () => {
  const clock = new FrozenClock(new Date("2026-12-01T00:00:00.000Z"));
  let harness: Awaited<ReturnType<typeof buildTestApp>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;

  beforeAll(async () => {
    ensureMigrated();
    harness = await buildTestApp(clock);
    org = await seedOrg(harness.bypass, "RetA");
  });

  afterAll(async () => {
    await closeTestApp(harness);
  });

  it("removes expired transient rows, keeps recent and business history, and is rerun-safe", async () => {
    const oldAccess = newId();
    const recentAccess = newId();
    const orderId = newId();
    await harness.bypass.order.create({
      data: {
        id: orderId,
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        channel: "KIOSK",
        status: "CONFIRMED",
        orderingSessionId: newId(),
        confirmedAt: clock.now(),
      },
    });
    await harness.bypass.payment.create({
      data: {
        id: newId(),
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId,
        method: "CASH",
        provider: "MANUAL",
        status: "SUCCEEDED",
        amountPaise: 8000n,
        idempotencyKey: `ret-pay-${orderId}`,
        providerCreateStatus: "ATTACHED",
        confirmedAt: clock.now(),
      },
    });
    await harness.bypass.orderAccessToken.create({
      data: {
        id: oldAccess,
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId,
        tokenHash: `old-${newId()}`,
        orderingSessionId: newId(),
        expiresAt: new Date("2026-10-01T00:00:00.000Z"),
      },
    });
    await harness.bypass.orderAccessToken.create({
      data: {
        id: recentAccess,
        organizationId: org.organizationId,
        restaurantId: org.restaurantId,
        locationId: org.locationId,
        orderId,
        tokenHash: `new-${newId()}`,
        orderingSessionId: newId(),
        expiresAt: new Date("2026-11-30T00:00:00.000Z"),
      },
    });
    const first = await runRetentionCleanup(harness.prisma, clock, harness.config);
    expect(first.orderAccessTokens).toBeGreaterThanOrEqual(1);
    expect(await harness.bypass.orderAccessToken.findUnique({ where: { id: oldAccess } })).toBeNull();
    expect(await harness.bypass.orderAccessToken.findUnique({ where: { id: recentAccess } })).toBeTruthy();
    expect(await harness.bypass.order.findUnique({ where: { id: orderId } })).toBeTruthy();
    const second = await runRetentionCleanup(harness.prisma, clock, harness.config);
    expect(second.orderAccessTokens).toBe(0);
  });

  it("does not run cleanup on every 1s tick and honors the configured interval", async () => {
    expect(resolveRetentionCleanupIntervalMs()).toBe(DEFAULT_RETENTION_CLEANUP_INTERVAL_MS);
    expect(harness.config.retention.cleanupIntervalMs).toBeGreaterThanOrEqual(300_000);
    let now = 1_000;
    let runs = 0;
    const otherWork: string[] = [];
    const scheduler = createRetentionScheduler({
      intervalMs: 600_000,
      now: () => now,
      run: async () => {
        runs += 1;
      },
    });
    expect((await scheduler.maybeRun()).ran).toBe(true);
    now += 1_000;
    expect((await scheduler.maybeRun()).ran).toBe(false);
    now += 1_000;
    expect((await scheduler.maybeRun()).ran).toBe(false);
    otherWork.push("outbox");
    now += 600_000;
    expect((await scheduler.maybeRun()).ran).toBe(true);
    expect(runs).toBe(2);
    expect(otherWork).toEqual(["outbox"]);
  });

  it("cleanup failure does not stop later work and retries later", async () => {
    let now = 0;
    let other = 0;
    const scheduler = createRetentionScheduler({
      intervalMs: 600_000,
      retryMs: 60_000,
      now: () => now,
      run: async () => {
        throw new Error("cleanup boom");
      },
    });
    const first = await scheduler.maybeRun();
    expect(first.ok).toBe(false);
    other += 1;
    now += 1_000;
    expect((await scheduler.maybeRun()).ran).toBe(false);
    other += 1;
    now += 60_000;
    expect((await scheduler.maybeRun()).ran).toBe(true);
    expect(other).toBe(2);
  });
});
