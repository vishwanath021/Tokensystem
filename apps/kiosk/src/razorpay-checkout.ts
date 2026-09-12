export interface RazorpayCheckoutConfig {
  publicCredentialRef: string;
  sessionId: string;
}

export type CheckoutOutcome = "browser_acknowledged" | "dismissed" | "unavailable";

/**
 * Launches Razorpay.js from server-provided key + order id only.
 * Browser success is UX; TokenSystem payment success comes from GET /orders/:id.
 */
export function checkoutConfigFromPayment(action: {
  type?: string;
  publicCredentialRef?: string;
  sessionId?: string;
} | null): RazorpayCheckoutConfig | null {
  if (!action || action.type !== "CHECKOUT") return null;
  if (!action.publicCredentialRef || !action.sessionId) return null;
  if (action.publicCredentialRef.includes("secret")) return null;
  return { publicCredentialRef: action.publicCredentialRef, sessionId: action.sessionId };
}

/** Records a browser checkout callback. Must never mark the order paid. */
export function applyBrowserCheckoutOutcome(
  current: { paid: boolean; tokenNumber: number | null },
  _outcome: CheckoutOutcome,
): { paid: boolean; tokenNumber: number | null } {
  return { paid: current.paid, tokenNumber: current.tokenNumber };
}

const PAID_ORDER_STATUSES = new Set(["CONFIRMED", "PREPARING", "READY"]);

/**
 * Derives kiosk paid/token UI from the authoritative order GET only.
 * Browser checkout callbacks must not be passed in.
 */
export function kioskPaymentPresentation(order: { status: string; tokenNumber: number | null }) {
  const paid = PAID_ORDER_STATUSES.has(order.status);
  return {
    paid,
    heading:
      order.status === "READY"
        ? "Ready"
        : order.status === "PREPARING"
          ? "Preparing"
          : order.status === "CONFIRMED"
            ? "Paid"
            : "Pay now",
    tokenNumber: paid ? order.tokenNumber : null,
  };
}

export async function loadRazorpayScript(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  const existing = document.querySelector("script[data-tokensystem-razorpay]");
  if (existing) return true;
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.async = true;
    script.dataset.tokensystemRazorpay = "1";
    script.onload = () => resolve(true);
    script.onerror = () => resolve(false);
    document.head.appendChild(script);
  });
}

declare global {
  interface Window {
    Razorpay?: new (options: Record<string, unknown>) => { open: () => void };
  }
}

/** Opens hosted Razorpay checkout. Does not call TokenSystem payment success APIs. */
export async function launchRazorpayCheckout(config: RazorpayCheckoutConfig): Promise<CheckoutOutcome> {
  const loaded = await loadRazorpayScript();
  if (!loaded || typeof window.Razorpay !== "function") return "unavailable";
  return new Promise((resolve) => {
    const checkout = new window.Razorpay({
      key: config.publicCredentialRef,
      order_id: config.sessionId,
      handler: () => resolve("browser_acknowledged"),
      modal: { ondismiss: () => resolve("dismissed") },
    });
    checkout.open();
  });
}
