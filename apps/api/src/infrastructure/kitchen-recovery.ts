import type { PrismaClient } from "@prisma/client";
import type { Clock } from "../lib/clock.js";
import { AppError } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { provisionOrder } from "../modules/kitchen/provisioning-service.js";
import type { TenantRunner } from "./tenant-tx.js";

export const KITCHEN_RECOVERY_PAGE_SIZE = 50;
export const KITCHEN_RECOVERY_MAX_PAGES = 6;
export const KITCHEN_RECOVERY_MAX_PROCESSED = 200;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 30 * 60 * 1000;

export function kitchenRecoveryNextRetryAt(attemptCount: number, now: Date): Date {
  const exp = Math.max(0, attemptCount - 1);
  const delay = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** exp);
  return new Date(now.getTime() + delay);
}

function errorCodeOf(error: unknown): string {
  if (error instanceof AppError) return error.code;
  return "KITCHEN_PROVISIONING_FAILED";
}

export async function recoverUnprovisionedKitchenOrders(
  prisma: PrismaClient,
  withTenant: TenantRunner,
  clock: Clock,
  olderThan = "5 seconds",
): Promise<number> {
  let afterConfirmedAt: Date | null = null;
  let afterId: string | null = null;
  let provisioned = 0;
  let processed = 0;

  for (let page = 0; page < KITCHEN_RECOVERY_MAX_PAGES && processed < KITCHEN_RECOVERY_MAX_PROCESSED; page += 1) {
    const remaining = KITCHEN_RECOVERY_MAX_PROCESSED - processed;
    const limit = Math.min(KITCHEN_RECOVERY_PAGE_SIZE, remaining);
    const due = await prisma.$queryRaw<
      Array<{ id: string; organization_id: string; confirmed_at: Date }>
    >`
      SELECT id, organization_id, confirmed_at
      FROM app.list_unprovisioned_kitchen_orders(
        ${olderThan}::interval,
        ${clock.now()}::timestamptz,
        ${afterConfirmedAt}::timestamptz,
        ${afterId}::uuid,
        ${limit}::int
      )
    `;
    if (due.length === 0) break;

    for (const row of due) {
      processed += 1;
      try {
        await withTenant(row.organization_id, async (tx) => {
          await provisionOrder(tx, clock, {
            organizationId: row.organization_id,
            orderId: row.id,
            actor: { type: "SYSTEM" },
          });
          await tx.kitchenProvisioningFailure.deleteMany({
            where: { orderId: row.id, organizationId: row.organization_id },
          });
        });
        provisioned += 1;
      } catch (error) {
        await recordProvisioningFailure(withTenant, clock, {
          organizationId: row.organization_id,
          orderId: row.id,
          errorCode: errorCodeOf(error),
        });
      }
      afterConfirmedAt = row.confirmed_at;
      afterId = row.id;
    }

    if (due.length < limit) break;
  }

  return provisioned;
}

async function recordProvisioningFailure(
  withTenant: TenantRunner,
  clock: Clock,
  input: { organizationId: string; orderId: string; errorCode: string },
): Promise<void> {
  await withTenant(input.organizationId, async (tx) => {
    const order = await tx.order.findFirst({
      where: { id: input.orderId, organizationId: input.organizationId },
    });
    if (!order) return;
    const existing = await tx.kitchenProvisioningFailure.findFirst({
      where: { orderId: order.id, organizationId: input.organizationId },
    });
    const attemptCount = (existing?.attemptCount ?? 0) + 1;
    const now = clock.now();
    const data = {
      attemptCount,
      lastAttemptAt: now,
      nextRetryAt: kitchenRecoveryNextRetryAt(attemptCount, now),
      lastErrorCode: input.errorCode,
    };
    if (existing) {
      await tx.kitchenProvisioningFailure.update({
        where: { id: existing.id },
        data,
      });
      return;
    }
    await tx.kitchenProvisioningFailure.create({
      data: {
        id: newId(),
        organizationId: order.organizationId,
        restaurantId: order.restaurantId,
        locationId: order.locationId,
        orderId: order.id,
        ...data,
      },
    });
  });
}

export async function handleKitchenOutboxEvent(
  withTenant: TenantRunner,
  clock: Clock,
  event: { event_type: string; organization_id: string; aggregate_id: string },
): Promise<void> {
  if (event.event_type !== "OrderConfirmed") return;
  await withTenant(event.organization_id, (tx) =>
    provisionOrder(tx, clock, {
      organizationId: event.organization_id,
      orderId: event.aggregate_id,
      actor: { type: "SYSTEM" },
    }),
  );
}
