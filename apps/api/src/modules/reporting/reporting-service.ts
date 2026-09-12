import {
  DEFAULT_REPORT_MAX_RANGE_DAYS,
  DEFAULT_REPORT_PAGE_SIZE,
  MAX_REPORT_PAGE_SIZE,
  SALES_ORDER_STATUSES,
} from "@tokensystem/shared";
import type { TenantDb } from "../../infrastructure/prisma.js";
import { Errors } from "../../lib/errors.js";
import { businessDateInTimeZone, businessDateRangeUtc, daysInclusive } from "../../lib/business-date.js";
import type { UserAuthContext } from "../identity/can-access-location.js";
import { requireLocationAccess, requirePermission } from "../identity/permissions.js";
import { getLocationForActor } from "../tenant/tenant-service.js";

export interface ReportRangeInput {
  locationId: string;
  fromDate?: string;
  toDate?: string;
  preset?: "TODAY" | "YESTERDAY" | "LAST_7_DAYS" | "THIS_MONTH";
  limit?: number;
  cursor?: string;
}

function pageLimit(limit?: number): number {
  if (!limit || !Number.isFinite(limit)) return DEFAULT_REPORT_PAGE_SIZE;
  return Math.min(MAX_REPORT_PAGE_SIZE, Math.max(1, Math.floor(limit)));
}

function decodeItemCursor(cursor?: string): { item: string; variant: string } | null {
  if (!cursor) return null;
  const [item, variant] = cursor.split("\t");
  if (!item) return null;
  return { item, variant: variant ?? "" };
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
}

function resolvePreset(preset: ReportRangeInput["preset"], now: Date, timeZone: string): { fromDate: string; toDate: string } {
  const today = businessDateInTimeZone(now, timeZone);
  if (preset === "YESTERDAY") {
    const y = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const date = businessDateInTimeZone(y, timeZone);
    return { fromDate: date, toDate: date };
  }
  if (preset === "LAST_7_DAYS") {
    const start = businessDateInTimeZone(new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000), timeZone);
    return { fromDate: start, toDate: today };
  }
  if (preset === "THIS_MONTH") {
    return { fromDate: `${today.slice(0, 8)}01`, toDate: today };
  }
  return { fromDate: today, toDate: today };
}

async function authorizedRange(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays: number,
) {
  requirePermission(actor, "reports.read");
  const location = await getLocationForActor(tx, actor, input.locationId);
  requireLocationAccess(actor, location);
  const preset = input.preset ? resolvePreset(input.preset, now, location.timezone) : null;
  const fromDate = input.fromDate ?? preset?.fromDate ?? businessDateInTimeZone(now, location.timezone);
  const toDate = input.toDate ?? preset?.toDate ?? fromDate;
  if (daysInclusive(fromDate, toDate) > maxRangeDays) {
    throw Errors.validation(`Date range cannot exceed ${maxRangeDays} days`);
  }
  const { from, to } = businessDateRangeUtc({ fromDate, toDate, timeZone: location.timezone });
  return { location, from, to, fromDate, toDate };
}

/**
 * Sales totals aggregated in SQL (integer paise). Excludes CAPTURED_MISMATCH and SUCCEEDED_DUPLICATE.
 * Read-only. Caller: GET /locations/:id/reports/sales.
 */
export async function getSalesSummary(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const rows = await tx.$queryRaw<
    Array<{ order_count: bigint; gross: bigint; tax: bigint; subtotal: bigint }>
  >`
    SELECT
      COUNT(*)::bigint AS order_count,
      COALESCE(SUM(o.total_paise), 0)::bigint AS gross,
      COALESCE(SUM(o.tax_paise), 0)::bigint AS tax,
      COALESCE(SUM(o.subtotal_paise), 0)::bigint AS subtotal
    FROM orders o
    WHERE o.location_id = ${location.id}::uuid
      AND o.organization_id = ${actor.organizationId}::uuid
      AND o.confirmed_at >= ${from}
      AND o.confirmed_at < ${to}
      AND o.status IN (${SALES_ORDER_STATUSES[0]}, ${SALES_ORDER_STATUSES[1]}, ${SALES_ORDER_STATUSES[2]}, ${SALES_ORDER_STATUSES[3]}, ${SALES_ORDER_STATUSES[4]}, ${SALES_ORDER_STATUSES[5]})
      AND EXISTS (
        SELECT 1 FROM payments p
        WHERE p.order_id = o.id
          AND p.organization_id = o.organization_id
          AND p.status = 'SUCCEEDED'
      )
  `;
  const row = rows[0];
  const count = Number(row?.order_count ?? 0n);
  const gross = row?.gross ?? 0n;
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    orderCount: count,
    grossSalesPaise: gross.toString(),
    taxPaise: (row?.tax ?? 0n).toString(),
    subtotalPaise: (row?.subtotal ?? 0n).toString(),
    averageOrderValuePaise: count === 0 ? "0" : (gross / BigInt(count)).toString(),
    aggregation: "sql",
  };
}

/**
 * Successful payment mix. Duplicate captures are not counted as revenue.
 */
export async function getPaymentBreakdown(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const rows = await tx.$queryRaw<Array<{ method: string; provider: string; count: bigint; amount: bigint }>>`
    SELECT p.method, p.provider, COUNT(*)::bigint AS count, COALESCE(SUM(p.amount_paise), 0)::bigint AS amount
    FROM payments p
    JOIN orders o ON o.id = p.order_id AND o.organization_id = p.organization_id
    WHERE p.location_id = ${location.id}::uuid
      AND p.organization_id = ${actor.organizationId}::uuid
      AND p.status = 'SUCCEEDED'
      AND p.confirmed_at >= ${from}
      AND p.confirmed_at < ${to}
      AND o.status IN (${SALES_ORDER_STATUSES[0]}, ${SALES_ORDER_STATUSES[1]}, ${SALES_ORDER_STATUSES[2]}, ${SALES_ORDER_STATUSES[3]}, ${SALES_ORDER_STATUSES[4]}, ${SALES_ORDER_STATUSES[5]})
    GROUP BY p.method, p.provider
    ORDER BY p.method, p.provider
  `;
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    aggregation: "sql",
    rows: rows.map((row) => ({
      method: row.method,
      provider: row.provider,
      count: Number(row.count),
      amountPaise: row.amount.toString(),
    })),
  };
}

/**
 * Item mix from immutable order snapshots, not today's menu.
 */
export async function getItemSales(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const limit = pageLimit(input.limit);
  const cursor = decodeItemCursor(input.cursor);
  const cursorItem = cursor?.item ?? null;
  const cursorVariant = cursor?.variant ?? null;
  const rows = await tx.$queryRaw<
    Array<{ item: string; variant: string | null; quantity: bigint; sales: bigint }>
  >`
    SELECT oi.name_snapshot AS item,
           oi.variant_name_snapshot AS variant,
           COALESCE(SUM(oi.quantity), 0)::bigint AS quantity,
           COALESCE(SUM(oi.line_total_paise), 0)::bigint AS sales
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id AND o.organization_id = oi.organization_id
    WHERE o.location_id = ${location.id}::uuid
      AND o.organization_id = ${actor.organizationId}::uuid
      AND o.confirmed_at >= ${from}
      AND o.confirmed_at < ${to}
      AND o.status IN (${SALES_ORDER_STATUSES[0]}, ${SALES_ORDER_STATUSES[1]}, ${SALES_ORDER_STATUSES[2]}, ${SALES_ORDER_STATUSES[3]}, ${SALES_ORDER_STATUSES[4]}, ${SALES_ORDER_STATUSES[5]})
      AND EXISTS (
        SELECT 1 FROM payments p
        WHERE p.order_id = o.id AND p.organization_id = o.organization_id AND p.status = 'SUCCEEDED'
      )
      AND (
        ${cursorItem}::text IS NULL
        OR (oi.name_snapshot, COALESCE(oi.variant_name_snapshot, '')) > (${cursorItem}, COALESCE(${cursorVariant}, ''))
      )
    GROUP BY oi.name_snapshot, oi.variant_name_snapshot
    ORDER BY oi.name_snapshot, COALESCE(oi.variant_name_snapshot, '')
    LIMIT ${limit + 1}
  `;
  const page = rows.slice(0, limit);
  const extra = rows[limit];
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    aggregation: "sql",
    nextCursor: extra && page[page.length - 1]
      ? `${page[page.length - 1]!.item}\t${page[page.length - 1]!.variant ?? ""}`
      : null,
    rows: page.map((row) => ({
      item: row.item,
      variant: row.variant,
      quantity: Number(row.quantity),
      salesPaise: row.sales.toString(),
    })),
  };
}

export async function getServiceModeBreakdown(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const rows = await tx.$queryRaw<Array<{ fulfillment_type: string | null; count: bigint; sales: bigint }>>`
    SELECT o.fulfillment_type, COUNT(*)::bigint AS count, COALESCE(SUM(o.total_paise), 0)::bigint AS sales
    FROM orders o
    WHERE o.location_id = ${location.id}::uuid
      AND o.organization_id = ${actor.organizationId}::uuid
      AND o.confirmed_at >= ${from}
      AND o.confirmed_at < ${to}
      AND o.status IN (${SALES_ORDER_STATUSES[0]}, ${SALES_ORDER_STATUSES[1]}, ${SALES_ORDER_STATUSES[2]}, ${SALES_ORDER_STATUSES[3]}, ${SALES_ORDER_STATUSES[4]}, ${SALES_ORDER_STATUSES[5]})
      AND EXISTS (
        SELECT 1 FROM payments p
        WHERE p.order_id = o.id AND p.organization_id = o.organization_id AND p.status = 'SUCCEEDED'
      )
    GROUP BY o.fulfillment_type
  `;
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    aggregation: "sql",
    rows: rows.map((row) => ({
      fulfillmentType: row.fulfillment_type ?? "UNKNOWN",
      count: Number(row.count),
      salesPaise: row.sales.toString(),
    })),
  };
}

/**
 * Hourly sales in the location timezone, never server UTC.
 */
export async function getHourlySales(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const rows = await tx.$queryRaw<Array<{ hour: string; order_count: bigint; sales: bigint }>>`
    SELECT to_char(timezone(${location.timezone}, o.confirmed_at), 'YYYY-MM-DD HH24') AS hour,
           COUNT(*)::bigint AS order_count,
           COALESCE(SUM(o.total_paise), 0)::bigint AS sales
    FROM orders o
    WHERE o.location_id = ${location.id}::uuid
      AND o.organization_id = ${actor.organizationId}::uuid
      AND o.confirmed_at >= ${from}
      AND o.confirmed_at < ${to}
      AND o.status IN (${SALES_ORDER_STATUSES[0]}, ${SALES_ORDER_STATUSES[1]}, ${SALES_ORDER_STATUSES[2]}, ${SALES_ORDER_STATUSES[3]}, ${SALES_ORDER_STATUSES[4]}, ${SALES_ORDER_STATUSES[5]})
      AND EXISTS (
        SELECT 1 FROM payments p
        WHERE p.order_id = o.id AND p.organization_id = o.organization_id AND p.status = 'SUCCEEDED'
      )
    GROUP BY 1
    ORDER BY 1
  `;
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    aggregation: "sql",
    rows: rows.map((row) => ({
      hour: row.hour,
      orderCount: Number(row.order_count),
      salesPaise: row.sales.toString(),
    })),
  };
}

export async function getKitchenPerformance(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const ready = await tx.orderStatusHistory.findMany({
    where: {
      locationId: location.id,
      organizationId: actor.organizationId,
      toStatus: "READY",
      createdAt: { gte: from, lt: to },
    },
    select: { orderId: true, createdAt: true, order: { select: { confirmedAt: true } } },
  });
  const prepMs = ready
    .map((row) => (row.order.confirmedAt ? row.createdAt.getTime() - row.order.confirmedAt.getTime() : null))
    .filter((value): value is number => value != null && value >= 0)
    .sort((a, b) => a - b);
  const tasks = await tx.kitchenTask.findMany({
    where: {
      locationId: location.id,
      organizationId: actor.organizationId,
      completedAt: { gte: from, lt: to },
    },
    select: { stationId: true, startedAt: true, completedAt: true, station: { select: { code: true, name: true } } },
  });
  const stations = new Map<string, { stationId: string; code: string; name: string; taskCount: number; durations: number[] }>();
  for (const task of tasks) {
    if (!task.startedAt || !task.completedAt) continue;
    const current = stations.get(task.stationId) ?? {
      stationId: task.stationId,
      code: task.station.code,
      name: task.station.name,
      taskCount: 0,
      durations: [],
    };
    current.taskCount += 1;
    current.durations.push(task.completedAt.getTime() - task.startedAt.getTime());
    stations.set(task.stationId, current);
  }
  const queued = await tx.kitchenTask.findMany({
    where: { locationId: location.id, organizationId: actor.organizationId, status: "QUEUED" },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { createdAt: true },
  });
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    ordersPrepared: ready.length,
    averagePrepMs: prepMs.length === 0 ? null : Math.round(prepMs.reduce((a, b) => a + b, 0) / prepMs.length),
    medianPrepMs: percentile(prepMs, 50),
    p95PrepMs: percentile(prepMs, 95),
    oldestQueuedAgeMs: queued[0] ? now.getTime() - queued[0].createdAt.getTime() : null,
    stations: [...stations.values()].map((station) => ({
      stationId: station.stationId,
      code: station.code,
      name: station.name,
      taskCount: station.taskCount,
      averageCompletionMs:
        station.durations.length === 0
          ? null
          : Math.round(station.durations.reduce((a, b) => a + b, 0) / station.durations.length),
    })),
  };
}

const exceptionSelect = {
  id: true,
  status: true,
  providerCreateStatus: true,
  method: true,
  amountPaise: true,
  createdAt: true,
  failureCode: true,
} as const;

function exceptionWhere(locationId: string, organizationId: string, now: Date, created?: { gte: Date; lt: Date }) {
  const stale = new Date(now.getTime() - 15 * 60 * 1000);
  return {
    locationId,
    organizationId,
    ...(created ? { createdAt: created } : {}),
    OR: [
      { status: { in: ["CAPTURED_MISMATCH", "SUCCEEDED_DUPLICATE"] } },
      { providerCreateStatus: "UNCERTAIN" },
      { AND: [{ status: { in: ["CREATED", "PENDING"] } }, { createdAt: { lt: stale } }] },
    ],
  };
}

function mapExceptionRows(payments: Array<{
  id: string;
  status: string;
  providerCreateStatus: string;
  method: string;
  amountPaise: bigint;
  createdAt: Date;
  failureCode: string | null;
}>) {
  return payments.map((row) => ({
    paymentId: row.id,
    status: row.status,
    providerCreateStatus: row.providerCreateStatus,
    method: row.method,
    amountPaise: row.amountPaise.toString(),
    createdAt: row.createdAt.toISOString(),
    refundRequired: row.status === "CAPTURED_MISMATCH" || row.status === "SUCCEEDED_DUPLICATE",
    failureCode: row.failureCode,
  }));
}

/**
 * Currently open payment exceptions, regardless of selected report date.
 * Read-only. Caller: reporting routes / admin OPEN NOW card.
 */
export async function getOpenPaymentExceptions(
  tx: TenantDb,
  actor: UserAuthContext,
  locationId: string,
  now: Date,
) {
  requirePermission(actor, "reports.read");
  const location = await getLocationForActor(tx, actor, locationId);
  requireLocationAccess(actor, location);
  const payments = await tx.payment.findMany({
    where: exceptionWhere(location.id, actor.organizationId, now),
    select: exceptionSelect,
    take: MAX_REPORT_PAGE_SIZE,
    orderBy: { createdAt: "desc" },
  });
  return {
    locationId: location.id,
    timezone: location.timezone,
    scope: "OPEN_NOW" as const,
    rows: mapExceptionRows(payments),
  };
}

/**
 * Exceptions whose createdAt falls in the selected business-date range.
 * Does not hide older open exceptions — use getOpenPaymentExceptions for those.
 */
export async function getPaymentExceptionsForRange(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const payments = await tx.payment.findMany({
    where: exceptionWhere(location.id, actor.organizationId, now, { gte: from, lt: to }),
    select: exceptionSelect,
    take: MAX_REPORT_PAGE_SIZE,
    orderBy: { createdAt: "desc" },
  });
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    scope: "CREATED_IN_RANGE" as const,
    rows: mapExceptionRows(payments),
  };
}

/**
 * Combined exception report: OPEN NOW vs CREATED IN SELECTED RANGE.
 */
export async function getPaymentExceptions(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const openNow = await getOpenPaymentExceptions(tx, actor, input.locationId, now);
  const createdInRange = await getPaymentExceptionsForRange(tx, actor, input, now, maxRangeDays);
  return {
    locationId: openNow.locationId,
    timezone: openNow.timezone,
    fromDate: createdInRange.fromDate,
    toDate: createdInRange.toDate,
    openNow,
    createdInRange,
    rows: createdInRange.rows,
  };
}

export async function getPrintNotificationOps(
  tx: TenantDb,
  actor: UserAuthContext,
  input: ReportRangeInput,
  now: Date,
  maxRangeDays = DEFAULT_REPORT_MAX_RANGE_DAYS,
) {
  const { location, from, to, fromDate, toDate } = await authorizedRange(tx, actor, input, now, maxRangeDays);
  const [printed, printFailed, sent, notifyFailed] = await Promise.all([
    tx.printJob.count({ where: { locationId: location.id, status: "PRINTED", createdAt: { gte: from, lt: to } } }),
    tx.printJob.count({
      where: { locationId: location.id, status: "FAILED_PERMANENT", createdAt: { gte: from, lt: to } },
    }),
    tx.notificationJob.count({ where: { locationId: location.id, status: "SENT", createdAt: { gte: from, lt: to } } }),
    tx.notificationJob.count({ where: { locationId: location.id, status: "FAILED", createdAt: { gte: from, lt: to } } }),
  ]);
  return {
    locationId: location.id,
    timezone: location.timezone,
    fromDate,
    toDate,
    printSuccess: printed,
    printFailure: printFailed,
    notificationSuccess: sent,
    notificationFailure: notifyFailed,
  };
}
