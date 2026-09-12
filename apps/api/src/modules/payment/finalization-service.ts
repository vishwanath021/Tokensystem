/**
 * Owns the only paid-order finalizer.
 * Confirms payment + order + token and writes OrderConfirmed; kitchen work is downstream.
 */
import type { TenantDb } from "../../infrastructure/prisma.js";
import type { Clock } from "../../lib/clock.js";
import { newId } from "../../lib/ids.js";
import { appendAudit } from "../audit/audit-writer.js";
import { jsonSafe, paiseToJson } from "../menu/money.js";
import { allocateToken } from "../token/allocate.js";
import { lockOrderThenPayments } from "./locks.js";
import { paymentError } from "./payment-errors.js";

export interface FinalizeResult {
  kind: "finalized" | "already_finalized" | "duplicate_capture" | "amount_mismatch" | "late_unfulfillable";
  orderId: string;
  paymentId: string;
  orderStatus: string;
  paymentStatus: string;
  tokenNumber: number | null;
}

/** Owns the single paid-order writer: SUCCEEDED payment, CONFIRMED order, token, and durable OrderConfirmed. Called by webhook, cash confirm, and reconciliation; does not create kitchen tasks. */
export async function finalizeCapturedPayment(
  tx: TenantDb,
  clock: Clock,
  paymentId: string,
  input: {
    organizationId: string;
    capturedAmountPaise: bigint;
    actorType: "PROVIDER" | "STAFF" | "SYSTEM";
    actorId?: string | null;
    requestId?: string;
    source: "WEBHOOK" | "POLL" | "CASHIER" | "SYSTEM";
  },
): Promise<FinalizeResult> {
  const seed = await tx.payment.findFirst({
    where: { id: paymentId, organizationId: input.organizationId },
  });
  if (!seed) throw paymentError("PAYMENT_NOT_PAYABLE", "Payment not found");

  const { order, payments } = await lockOrderThenPayments(tx, input.organizationId, seed.orderId);
  const payment = payments.find((row) => row.id === paymentId);
  if (!payment) throw paymentError("PAYMENT_NOT_PAYABLE", "Payment not found");
  if (payment.organization_id !== order.organization_id) {
    throw paymentError("PAYMENT_NOT_PAYABLE", "Payment tenant mismatch");
  }

  if (input.capturedAmountPaise !== payment.amount_paise || payment.amount_paise !== order.total_paise) {
    await recordAmountMismatch(tx, clock, order, payment, input);
    return {
      kind: "amount_mismatch",
      orderId: order.id,
      paymentId: payment.id,
      orderStatus: order.status,
      paymentStatus: payment.status,
      tokenNumber: await currentTokenNumber(tx, order.id, order.organization_id),
    };
  }

  const winner = payments.find((row) => row.status === "SUCCEEDED");
  const existingToken = await tx.token.findFirst({
    where: { orderId: order.id, organizationId: order.organization_id },
  });

  if (
    winner &&
    (winner.id !== payment.id ||
      (payment.provider_payment_id &&
        winner.provider_payment_id &&
        winner.provider_payment_id !== payment.provider_payment_id))
  ) {
    if (winner.id === payment.id && existingToken && (order.status === "CONFIRMED" || Boolean(order.confirmed_at))) {
      return {
        kind: "already_finalized",
        orderId: order.id,
        paymentId: payment.id,
        orderStatus: order.status,
        paymentStatus: "SUCCEEDED",
        tokenNumber: existingToken.tokenNumber,
      };
    }
    await markDuplicateCapture(tx, clock, order, payment, input);
    return {
      kind: "duplicate_capture",
      orderId: order.id,
      paymentId: payment.id,
      orderStatus: order.status,
      paymentStatus: "SUCCEEDED_DUPLICATE",
      tokenNumber: existingToken?.tokenNumber ?? null,
    };
  }

  if (payment.status === "SUCCEEDED" && existingToken && (order.status === "CONFIRMED" || Boolean(order.confirmed_at))) {
    return {
      kind: "already_finalized",
      orderId: order.id,
      paymentId: payment.id,
      orderStatus: order.status,
      paymentStatus: "SUCCEEDED",
      tokenNumber: existingToken.tokenNumber,
    };
  }

  const canReopen =
    (order.status === "AWAITING_PAYMENT" ||
      ((order.status === "EXPIRED" || order.status === "CANCELLED") && !order.confirmed_at)) &&
    !winner;

  if (!canReopen) {
    if (order.confirmed_at) {
      await markDuplicateCapture(tx, clock, order, payment, input);
      return {
        kind: "late_unfulfillable",
        orderId: order.id,
        paymentId: payment.id,
        orderStatus: order.status,
        paymentStatus: "SUCCEEDED_DUPLICATE",
        tokenNumber: existingToken?.tokenNumber ?? null,
      };
    }
    throw paymentError("PAYMENT_NOT_PAYABLE", "Order is not payable");
  }

  const location = await tx.location.findFirst({
    where: { id: order.location_id, organizationId: order.organization_id },
  });
  if (!location) throw paymentError("PAYMENT_NOT_PAYABLE", "Location not found");
  const settings = await tx.locationSettings.findFirst({
    where: { locationId: location.id, organizationId: order.organization_id },
  });
  if (!settings) throw paymentError("PAYMENT_NOT_PAYABLE", "Location settings not found");

  const fromStatus = order.status;
  await tx.payment.update({
    where: { id: payment.id },
    data: {
      status: "SUCCEEDED",
      confirmedAt: clock.now(),
      confirmedByUserId: input.actorType === "STAFF" ? input.actorId ?? null : null,
      failureCode: null,
      failureMessage: null,
      version: payment.version + 1,
    },
  });
  await tx.order.update({
    where: { id: order.id },
    data: {
      status: "CONFIRMED",
      confirmedAt: clock.now(),
      version: order.version + 1,
      correlationId: input.requestId ?? order.correlation_id,
    },
  });
  await tx.orderStatusHistory.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      restaurantId: order.restaurant_id,
      locationId: order.location_id,
      orderId: order.id,
      fromStatus,
      toStatus: "CONFIRMED",
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      reason: fromStatus === "EXPIRED" ? "UNEXPIRE_ON_CAPTURE" : fromStatus === "CANCELLED" ? "UNCANCEL_ON_CAPTURE" : "PAYMENT_FINALIZED",
    },
  });
  const token = await allocateToken(tx, {
    organizationId: order.organization_id,
    restaurantId: order.restaurant_id,
    locationId: order.location_id,
    orderId: order.id,
    timezone: location.timezone,
    tokenResetPolicy: settings.tokenResetPolicy,
    now: clock.now(),
  });
  await tx.outboxEvent.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      locationId: order.location_id,
      aggregateType: "payment",
      aggregateId: payment.id,
      eventType: "PaymentSucceeded",
      payload: jsonSafe({ paymentId: payment.id, orderId: order.id, amountPaise: paiseToJson(payment.amount_paise) }),
      correlationId: input.requestId ?? null,
    },
  });
  await tx.outboxEvent.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      locationId: order.location_id,
      aggregateType: "order",
      aggregateId: order.id,
      eventType: "OrderConfirmed",
      payload: jsonSafe({ orderId: order.id, paymentId: payment.id }),
      correlationId: input.requestId ?? null,
    },
  });
  await tx.outboxEvent.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      locationId: order.location_id,
      aggregateType: "token",
      aggregateId: token.id,
      eventType: "TokenAllocated",
      payload: jsonSafe({ orderId: order.id, tokenNumber: token.tokenNumber, periodKey: token.periodKey }),
      correlationId: input.requestId ?? null,
    },
  });
  await appendAudit(tx, {
    organizationId: order.organization_id,
    locationId: order.location_id,
    actorType: input.actorType === "STAFF" ? "STAFF" : "SYSTEM",
    actorId: input.actorId ?? undefined,
    action: "PAYMENT_FINALIZED",
    entityType: "payment",
    entityId: payment.id,
    after: { orderId: order.id, tokenNumber: token.tokenNumber, fromStatus },
    requestId: input.requestId,
  });
  if (fromStatus === "EXPIRED") {
    await appendAudit(tx, {
      organizationId: order.organization_id,
      locationId: order.location_id,
      actorType: "SYSTEM",
      action: "UNEXPIRE_ON_CAPTURE",
      entityType: "order",
      entityId: order.id,
      requestId: input.requestId,
    });
  }
  if (fromStatus === "CANCELLED") {
    await appendAudit(tx, {
      organizationId: order.organization_id,
      locationId: order.location_id,
      actorType: "SYSTEM",
      action: "UNCANCEL_ON_CAPTURE",
      entityType: "order",
      entityId: order.id,
      requestId: input.requestId,
    });
  }
  return {
    kind: "finalized",
    orderId: order.id,
    paymentId: payment.id,
    orderStatus: "CONFIRMED",
    paymentStatus: "SUCCEEDED",
    tokenNumber: token.tokenNumber,
  };
}

async function currentTokenNumber(tx: TenantDb, orderId: string, organizationId: string) {
  const token = await tx.token.findFirst({ where: { orderId, organizationId } });
  return token?.tokenNumber ?? null;
}

async function markDuplicateCapture(
  tx: TenantDb,
  clock: Clock,
  order: { id: string; organization_id: string; restaurant_id: string; location_id: string },
  payment: { id: string; status: string; amount_paise: bigint; provider: string; provider_account_id: string | null; version: number },
  input: { actorType: string; actorId?: string | null; requestId?: string; source: string },
) {
  const already = payment.status === "SUCCEEDED_DUPLICATE";
  if (!already) {
    await tx.payment.update({
      where: { id: payment.id },
      data: { status: "SUCCEEDED_DUPLICATE", confirmedAt: clock.now(), version: payment.version + 1 },
    });
  }
  await recordRefundRequired(tx, order, payment, "DOUBLE_CAPTURE", input.actorId ?? null);
  if (already) return;
  await tx.outboxEvent.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      locationId: order.location_id,
      aggregateType: "payment",
      aggregateId: payment.id,
      eventType: "PaymentDuplicateDetected",
      payload: jsonSafe({ paymentId: payment.id, orderId: order.id }),
      correlationId: input.requestId ?? null,
    },
  });
  await appendAudit(tx, {
    organizationId: order.organization_id,
    locationId: order.location_id,
    actorType: "SYSTEM",
    actorId: input.actorId ?? undefined,
    action: "DOUBLE_CAPTURE_DETECTED",
    entityType: "payment",
    entityId: payment.id,
    after: { orderId: order.id },
    requestId: input.requestId,
  });
}

async function recordAmountMismatch(
  tx: TenantDb,
  _clock: Clock,
  order: { id: string; organization_id: string; restaurant_id: string; location_id: string; total_paise: bigint },
  payment: {
    id: string;
    status: string;
    amount_paise: bigint;
    provider: string;
    provider_account_id: string | null;
    failure_code: string | null;
  },
  input: { capturedAmountPaise: bigint; actorId?: string | null; requestId?: string },
) {
  const already = payment.status === "CAPTURED_MISMATCH" && payment.failure_code === "AMOUNT_MISMATCH";
  if (!already) {
    await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: "CAPTURED_MISMATCH",
        failureCode: "AMOUNT_MISMATCH",
        failureMessage: `captured ${input.capturedAmountPaise.toString()} expected ${payment.amount_paise.toString()}`,
        capturedAmountPaise: input.capturedAmountPaise,
      },
    });
  }
  await recordRefundRequired(
    tx,
    order,
    { ...payment, amount_paise: input.capturedAmountPaise },
    "AMOUNT_MISMATCH",
    input.actorId ?? null,
  );
  if (already) return;
  await tx.outboxEvent.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      locationId: order.location_id,
      aggregateType: "payment",
      aggregateId: payment.id,
      eventType: "PaymentAmountMismatch",
      payload: jsonSafe({
        paymentId: payment.id,
        orderId: order.id,
        expectedPaise: paiseToJson(payment.amount_paise),
        capturedPaise: paiseToJson(input.capturedAmountPaise),
      }),
      correlationId: input.requestId ?? null,
    },
  });
  await appendAudit(tx, {
    organizationId: order.organization_id,
    locationId: order.location_id,
    actorType: "SYSTEM",
    action: "PAYMENT_AMOUNT_MISMATCH",
    entityType: "payment",
    entityId: payment.id,
    after: {
      expectedPaise: paiseToJson(order.total_paise),
      capturedPaise: paiseToJson(input.capturedAmountPaise),
    },
    requestId: input.requestId,
  });
}

async function recordRefundRequired(
  tx: TenantDb,
  order: { id: string; organization_id: string; restaurant_id: string; location_id: string },
  payment: { id: string; amount_paise: bigint; provider: string; provider_account_id: string | null },
  reason: string,
  createdByUserId: string | null,
) {
  const existing = await tx.refund.findFirst({
    where: { paymentId: payment.id, organizationId: order.organization_id, reason },
  });
  if (existing) return existing;
  return tx.refund.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      restaurantId: order.restaurant_id,
      locationId: order.location_id,
      paymentId: payment.id,
      orderId: order.id,
      providerAccountId: payment.provider_account_id,
      provider: payment.provider,
      amountPaise: payment.amount_paise,
      status: "PENDING",
      reason,
      createdByUserId,
    },
  });
}
