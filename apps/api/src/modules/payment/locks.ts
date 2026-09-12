import type { TenantDb } from "../../infrastructure/prisma.js";
import { Errors } from "../../lib/errors.js";

/**
 * Shared lock order for finalize, cash confirm, expiry, webhook, and reconciliation:
 * 1. orders FOR UPDATE
 * 2. payments for that order FOR UPDATE
 * Never lock payments before orders.
 */
export async function lockOrderThenPayments(
  tx: TenantDb,
  organizationId: string,
  orderId: string,
) {
  const orders = await tx.$queryRaw<
    Array<{
      id: string;
      organization_id: string;
      restaurant_id: string;
      location_id: string;
      status: string;
      total_paise: bigint;
      confirmed_at: Date | null;
      expires_at: Date | null;
      version: number;
      order_number: string | null;
      correlation_id: string | null;
    }>
  >`
    SELECT id, organization_id, restaurant_id, location_id, status, total_paise,
           confirmed_at, expires_at, version, order_number, correlation_id
    FROM orders
    WHERE id = ${orderId}::uuid AND organization_id = ${organizationId}::uuid
    FOR UPDATE
  `;
  const order = orders[0];
  if (!order) throw Errors.notFound();
  const payments = await tx.$queryRaw<
    Array<{
      id: string;
      organization_id: string;
      restaurant_id: string;
      location_id: string;
      order_id: string;
      method: string;
      provider: string;
      status: string;
      amount_paise: bigint;
      provider_account_id: string | null;
      provider_payment_id: string | null;
      failure_code: string | null;
      version: number;
      expires_at: Date | null;
      created_at: Date;
    }>
  >`
    SELECT id, organization_id, restaurant_id, location_id, order_id, method, provider,
           status, amount_paise, provider_account_id, provider_payment_id, failure_code, version,
           expires_at, created_at
    FROM payments
    WHERE order_id = ${orderId}::uuid AND organization_id = ${organizationId}::uuid
    ORDER BY created_at ASC
    FOR UPDATE
  `;
  return { order, payments };
}
