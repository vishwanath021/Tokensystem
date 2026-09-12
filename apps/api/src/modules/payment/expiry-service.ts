import type { TenantDb } from "../../infrastructure/prisma.js";
import type { Clock } from "../../lib/clock.js";
import { newId } from "../../lib/ids.js";
import { MOCK_UPI_TTL_MS } from "./mock-upi-provider.js";
import { lockOrderThenPayments } from "./locks.js";

/** Expires an unpaid AWAITING_PAYMENT order under the same lock order as finalize. Triggered by the payment expiry worker. */
export async function expireUnpaidOrder(
  tx: TenantDb,
  clock: Clock,
  organizationId: string,
  orderId: string,
) {
  const { order, payments } = await lockOrderThenPayments(tx, organizationId, orderId);
  if (order.status !== "AWAITING_PAYMENT") return { changed: false, status: order.status };
  if (payments.some((row) => row.status === "SUCCEEDED" || row.status === "SUCCEEDED_DUPLICATE")) {
    return { changed: false, status: order.status };
  }
  if (order.confirmed_at) return { changed: false, status: order.status };
  await tx.order.update({
    where: { id: order.id },
    data: { status: "EXPIRED", cancelledAt: clock.now() },
  });
  await tx.orderStatusHistory.create({
    data: {
      id: newId(),
      organizationId: order.organization_id,
      restaurantId: order.restaurant_id,
      locationId: order.location_id,
      orderId: order.id,
      fromStatus: "AWAITING_PAYMENT",
      toStatus: "EXPIRED",
      actorType: "SYSTEM",
      reason: "unpaid_ttl",
    },
  });
  for (const payment of payments.filter((row) => row.status === "CREATED" || row.status === "PENDING")) {
    await tx.payment.update({
      where: { id: payment.id },
      data: { status: "CANCELLED", failureCode: "ORDER_EXPIRED" },
    });
  }
  return { changed: true, status: "EXPIRED" };
}

/** Marks a stale live UPI attempt FAILED/EXPIRED without confirming the order. Used by the payment expiry sweep. */
export async function expireStaleUpiAttempt(
  tx: TenantDb,
  clock: Clock,
  organizationId: string,
  paymentId: string,
) {
  const payment = await tx.payment.findFirst({
    where: { id: paymentId, organizationId, method: "UPI" },
  });
  if (!payment || (payment.status !== "CREATED" && payment.status !== "PENDING")) {
    return { changed: false };
  }
  const { order, payments } = await lockOrderThenPayments(tx, organizationId, payment.orderId);
  const locked = payments.find((row) => row.id === paymentId);
  if (!locked || (locked.status !== "CREATED" && locked.status !== "PENDING")) {
    return { changed: false };
  }
  if (order.status !== "AWAITING_PAYMENT") return { changed: false };
  const now = clock.now();
  if (locked.expires_at) {
    if (locked.expires_at > now) return { changed: false };
  } else if (new Date(locked.created_at.getTime() + MOCK_UPI_TTL_MS) > now) {
    return { changed: false };
  }
  await tx.payment.update({
    where: { id: paymentId },
    data: { status: "FAILED", failureCode: "PAYMENT_EXPIRED" },
  });
  return { changed: true };
}
