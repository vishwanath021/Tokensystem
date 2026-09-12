import type { PrismaClient } from "@prisma/client";
import type { Clock } from "../lib/clock.js";
import type { TenantRunner } from "./tenant-tx.js";
import { expireStaleUpiAttempt, expireUnpaidOrder } from "../modules/payment/expiry-service.js";
import { reconcilePendingPayments } from "../modules/payment/reconciliation.js";
import type { PaymentProvider } from "../modules/payment/provider.js";
import type { PaymentProviderRegistry } from "../modules/payment/provider-registry.js";

/** Worker pass that expires unpaid orders and stale UPI attempts. Invoked each worker tick. */
export async function sweepPaymentExpiry(prisma: PrismaClient, withTenant: TenantRunner, clock: Clock) {
  const due = await prisma.$queryRaw<Array<{ id: string; organization_id: string }>>`
    SELECT id, organization_id FROM app.list_due_awaiting_payment_orders()
  `;
  let expired = 0;
  for (const row of due) {
    const result = await withTenant(row.organization_id, (tx) => expireUnpaidOrder(tx, clock, row.organization_id, row.id));
    if (result.changed) expired += 1;
  }
  const stale = await prisma.$queryRaw<Array<{ id: string; organization_id: string }>>`
    SELECT id, organization_id FROM app.list_stale_pending_upi_payments(interval '15 minutes')
  `;
  for (const row of stale) {
    await withTenant(row.organization_id, (tx) => expireStaleUpiAttempt(tx, clock, row.organization_id, row.id));
  }
  return { expired, staleAttempts: stale.length };
}

/** Worker pass that polls the payment provider for missed SUCCEEDED captures and finalizes them. */
export async function sweepPaymentReconciliation(
  prisma: PrismaClient,
  withTenant: TenantRunner,
  clock: Clock,
  provider: PaymentProvider | PaymentProviderRegistry,
) {
  const stale = await prisma.$queryRaw<Array<{ id: string; organization_id: string }>>`
    SELECT id, organization_id FROM app.list_pending_upi_for_reconciliation(interval '2 minutes')
  `;
  const orgs = [...new Set(stale.map((row) => row.organization_id))];
  let finalized = 0;
  for (const organizationId of orgs) {
    const result = await reconcilePendingPayments(withTenant, clock, provider, organizationId);
    finalized += result.finalized;
  }
  return { organizations: orgs.length, finalized };
}
