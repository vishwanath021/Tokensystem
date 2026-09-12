import { describe, expect, it } from "vitest";
import {
  applyBrowserCheckoutOutcome,
  checkoutConfigFromPayment,
  kioskPaymentPresentation,
} from "../../kiosk/src/razorpay-checkout.ts";

describe("Phase 7 checkout UI helpers", () => {
  it("launches only from server CHECKOUT config and never treats browser success as paid", () => {
    expect(
      checkoutConfigFromPayment({
        type: "CHECKOUT",
        publicCredentialRef: "rzp_test_phase7key",
        sessionId: "order_mem_1",
      }),
    ).toEqual({ publicCredentialRef: "rzp_test_phase7key", sessionId: "order_mem_1" });
    expect(checkoutConfigFromPayment({ type: "QR", qrPayload: "MOCK" })).toBeNull();
    expect(
      applyBrowserCheckoutOutcome({ paid: false, tokenNumber: null }, "browser_acknowledged"),
    ).toEqual({ paid: false, tokenNumber: null });
    expect(applyBrowserCheckoutOutcome({ paid: false, tokenNumber: null }, "dismissed")).toEqual({
      paid: false,
      tokenNumber: null,
    });
  });

  it("shows token only after the server order is CONFIRMED", () => {
    const afterBrowser = applyBrowserCheckoutOutcome({ paid: false, tokenNumber: null }, "browser_acknowledged");
    const awaiting = kioskPaymentPresentation({ status: "AWAITING_PAYMENT", tokenNumber: null });
    expect(afterBrowser.paid).toBe(false);
    expect(awaiting.paid).toBe(false);
    expect(awaiting.heading).toBe("Pay now");
    expect(awaiting.tokenNumber).toBeNull();
    const confirmed = kioskPaymentPresentation({ status: "CONFIRMED", tokenNumber: 42 });
    expect(confirmed.paid).toBe(true);
    expect(confirmed.heading).toBe("Paid");
    expect(confirmed.tokenNumber).toBe(42);
  });
});
