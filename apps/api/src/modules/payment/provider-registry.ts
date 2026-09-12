import { paymentError } from "./payment-errors.js";
import type { PaymentProvider } from "./provider.js";

export interface PaymentProviderRegistry {
  forAccount(account: { provider: string }): PaymentProvider;
}

/** Selects the Phase 4 PaymentProvider for a provider_accounts row. Called by create/webhook/reconcile. */
export function getPaymentProvider(
  account: { provider: string },
  deps: { mockUpi: PaymentProvider; razorpay: PaymentProvider },
): PaymentProvider {
  if (account.provider === "RAZORPAY") return deps.razorpay;
  if (account.provider === "MOCK_UPI" || account.provider === "MOCK") return deps.mockUpi;
  throw paymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", "Unsupported payment provider");
}

/** Builds the mock + Razorpay registry used by API context and the worker. */
export function createPaymentProviderRegistry(deps: {
  mockUpi: PaymentProvider;
  razorpay: PaymentProvider;
}): PaymentProviderRegistry {
  return { forAccount: (account) => getPaymentProvider(account, deps) };
}
