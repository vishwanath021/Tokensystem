import { parseLocationCapabilities } from "@tokensystem/shared";
import type { TenantDb } from "../../infrastructure/prisma.js";
import { getCustomerOrder, type CustomerOrderView } from "../ordering/checkout-service.js";
import { loadOrderContact } from "../notification/contact-service.js";
import { toCustomerPayment, type CustomerPaymentView } from "./payment-service.js";

/** Customer poll view: order, live/succeeded payment, token number, and allowed methods. Used after place and during pay. */
export async function getCustomerOrderWithPayment(
  tx: TenantDb,
  organizationId: string,
  orderId: string,
): Promise<
  CustomerOrderView & {
    payment: CustomerPaymentView | null;
    tokenNumber: number | null;
    paymentStatus: string | null;
    allowedPaymentMethods: string[];
    contact: Awaited<ReturnType<typeof loadOrderContact>>;
    customerPhoneEnabled: boolean;
    statusMessage: string;
  }
> {
  const order = await getCustomerOrder(tx, organizationId, orderId);
  const payments = await tx.payment.findMany({
    where: { orderId, organizationId },
    orderBy: { createdAt: "desc" },
  });
  const current =
    payments.find((row) => row.status === "SUCCEEDED") ??
    payments.find((row) => row.status === "CREATED" || row.status === "PENDING") ??
    payments[0] ??
    null;
  const token = await tx.token.findFirst({ where: { orderId, organizationId } });
  const full = await tx.order.findFirst({ where: { id: orderId, organizationId } });
  const settings = full
    ? await tx.locationSettings.findFirst({
        where: { locationId: full.locationId, organizationId },
      })
    : null;
  const capabilities = parseLocationCapabilities(settings?.capabilities);
  const contact = await loadOrderContact(tx, organizationId, orderId);
  return {
    ...order,
    contact,
    customerPhoneEnabled: capabilities.customerPhoneEnabled,
    payment: current ? toCustomerPayment(current) : null,
    tokenNumber: token?.tokenNumber ?? null,
    paymentStatus: current?.status ?? null,
    statusMessage: customerStatusMessage(order.status, token?.tokenNumber ?? null),
    allowedPaymentMethods: [
      ...(capabilities.upiEnabled ? ["UPI"] : []),
      ...(capabilities.cashEnabled ? ["CASH"] : []),
    ],
  };
}

function customerStatusMessage(status: string, tokenNumber: number | null): string {
  if (status === "CONFIRMED") return "Order received";
  if (status === "PREPARING") return "Preparing your order";
  if (status === "READY") {
    return tokenNumber != null ? `Token ${tokenNumber} is ready` : "Your order is ready";
  }
  return status;
}
