import type { TenantDb } from "../../infrastructure/prisma.js";
import type { Clock } from "../../lib/clock.js";
import { Errors } from "../../lib/errors.js";
import { requireLocationAccess, requirePermission } from "../identity/permissions.js";
import type { UserAuthContext } from "../identity/can-access-location.js";
import { getLocationForActor } from "../tenant/tenant-service.js";
import { finalizeCapturedPayment } from "./finalization-service.js";
import { paymentError } from "./payment-errors.js";

/** Cashier-confirmed cash capture that enters finalizeCapturedPayment. Requires payment.cash_confirm and location access. */
export async function confirmCashPayment(
  tx: TenantDb,
  clock: Clock,
  actor: UserAuthContext,
  locationId: string,
  paymentId: string,
  requestId?: string,
) {
  requirePermission(actor, "payment.cash_confirm");
  const location = await getLocationForActor(tx, actor, locationId);
  requireLocationAccess(actor, location);
  const payment = await tx.payment.findFirst({
    where: { id: paymentId, organizationId: actor.organizationId, locationId },
  });
  if (!payment) throw Errors.notFound();
  if (payment.method !== "CASH") {
    throw paymentError("PAYMENT_NOT_PAYABLE", "Payment is not a cash attempt");
  }
  if (payment.status === "SUCCEEDED") {
    return finalizeCapturedPayment(tx, clock, payment.id, {
      organizationId: actor.organizationId,
      capturedAmountPaise: payment.amountPaise,
      actorType: "STAFF",
      actorId: actor.userId,
      requestId,
      source: "CASHIER",
    });
  }
  if (payment.status !== "PENDING" && payment.status !== "CREATED") {
    throw paymentError("PAYMENT_NOT_PAYABLE", "Cash payment is not awaiting confirmation");
  }
  return finalizeCapturedPayment(tx, clock, payment.id, {
    organizationId: actor.organizationId,
    capturedAmountPaise: payment.amountPaise,
    actorType: "STAFF",
    actorId: actor.userId,
    requestId,
    source: "CASHIER",
  });
}
