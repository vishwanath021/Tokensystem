import { hmacSha256Hex, timingSafeEqualHex } from "../../lib/crypto.js";
import {
  fallbackWebhookEventId,
  type CreatePaymentInput,
  type NormalizedPaymentEvent,
  type PaymentProvider,
} from "./provider.js";
import {
  mapRazorpayClientError,
  RazorpayProviderError,
  type RazorpayClient,
  type RazorpayOrder,
  type RazorpayPayment,
} from "./razorpay-client.js";
import type { RazorpayCredentialPort } from "./razorpay-credentials.js";

const CHECKOUT_TTL_MS = 15 * 60 * 1000;

/** Deterministic Razorpay receipt for a local payment id. Used on create and bounded recover-by-receipt. */
export function razorpayReceiptForPayment(paymentId: string) {
  return paymentId.replaceAll("-", "").slice(0, 40);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function paymentEntity(payload: Record<string, unknown>): Record<string, unknown> | null {
  const payment = asRecord(payload.payload) ? asRecord((payload.payload as Record<string, unknown>).payment) : null;
  const entity = payment ? asRecord(payment.entity) : null;
  return entity ?? asRecord(payload.payment) ?? null;
}

/** Razorpay Orders adapter. Creates provider orders and verifies webhooks; never confirms TokenSystem orders. */
export class RazorpayPaymentProvider implements PaymentProvider {
  readonly name = "RAZORPAY";

  constructor(
    private readonly client: RazorpayClient,
    private readonly credentials: RazorpayCredentialPort,
  ) {}

  /**
   * Creates a Razorpay provider order for an existing local payment attempt.
   * Called by checkout after the local attempt is committed; never determines payment success.
   */
  async createPayment(input: CreatePaymentInput) {
    if (input.amount.currency !== "INR") {
      throw new RazorpayProviderError("Only INR is supported", "invalid_response");
    }
    const creds = await this.credentials.load({
      providerAccountId: input.providerAccountId,
      organizationId: input.organizationId,
    });
    const amount = Number(input.amount.paise);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new RazorpayProviderError("Invalid amount", "invalid_response");
    }
    let response;
    try {
      response = await this.client.request({
        method: "POST",
        path: "/orders",
        keyId: creds.keyId,
        keySecret: creds.keySecret,
        idempotencyKey: input.idempotencyKey,
        body: {
          amount,
          currency: "INR",
          receipt: razorpayReceiptForPayment(input.paymentId),
          payment_capture: 1,
          notes: {
            paymentId: input.paymentId,
            orderId: input.orderId,
            locationId: input.locationId,
          },
        },
      });
    } catch (error) {
      throw mapRazorpayClientError(error);
    }
    const order = asRecord(response.json) as RazorpayOrder | null;
    if (response.status >= 400 || !order?.id || typeof order.amount !== "number") {
      throw mapRazorpayClientError(new RazorpayProviderError("create order failed", "invalid_response"));
    }
    if (order.amount !== amount || (order.currency ?? "INR") !== "INR") {
      throw mapRazorpayClientError(new RazorpayProviderError("provider amount mismatch", "invalid_response"));
    }
    return this.toCheckoutSession(order, creds.keyId);
  }

  /**
   * Bounded recover-by-receipt lookup after an uncertain create. Called before a second POST /orders.
   * Razorpay list is filtered by receipt (count ≤ 5); does not page provider history.
   */
  async findCreatedOrder(input: CreatePaymentInput) {
    const creds = await this.credentials.load({
      providerAccountId: input.providerAccountId,
      organizationId: input.organizationId,
    });
    const receipt = razorpayReceiptForPayment(input.paymentId);
    const amount = Number(input.amount.paise);
    let response;
    try {
      response = await this.client.request({
        method: "GET",
        path: `/orders?receipt=${encodeURIComponent(receipt)}&count=5`,
        keyId: creds.keyId,
        keySecret: creds.keySecret,
      });
    } catch (error) {
      if (error instanceof RazorpayProviderError && error.kind === "timeout") return null;
      throw mapRazorpayClientError(error);
    }
    const body = asRecord(response.json);
    const items = Array.isArray(body?.items) ? body.items : [];
    const match = items
      .map((row) => asRecord(row) as RazorpayOrder | null)
      .find((row) => row?.receipt === receipt && row.amount === amount && typeof row.id === "string");
    if (!match) return null;
    return this.toCheckoutSession(match, creds.keyId);
  }

  private toCheckoutSession(order: RazorpayOrder, keyId: string) {
    const expiresAt = new Date(Date.now() + CHECKOUT_TTL_MS).toISOString();
    return {
      providerPaymentId: order.id,
      providerOrderId: order.id,
      action: {
        type: "CHECKOUT" as const,
        publicCredentialRef: keyId,
        sessionId: order.id,
        expiresAt,
      },
    };
  }

  /**
   * Reads current Razorpay payment/order status for reconciliation.
   * Called by the worker; timeout leaves local state unchanged.
   */
  async getPaymentStatus(ref: {
    organizationId?: string;
    providerAccountId: string;
    providerPaymentId?: string;
    providerOrderId?: string;
  }) {
    if (!ref.organizationId) {
      throw new RazorpayProviderError("Razorpay status query requires organization", "configuration");
    }
    const creds = await this.credentials.load({
      providerAccountId: ref.providerAccountId,
      organizationId: ref.organizationId,
    });
    const orderId = ref.providerOrderId ?? (ref.providerPaymentId?.startsWith("order_") ? ref.providerPaymentId : undefined);
    const paymentId = ref.providerPaymentId?.startsWith("pay_") ? ref.providerPaymentId : undefined;
    try {
      if (paymentId) {
        const response = await this.client.request({
          method: "GET",
          path: `/payments/${paymentId}`,
          keyId: creds.keyId,
          keySecret: creds.keySecret,
        });
        const payment = asRecord(response.json) as RazorpayPayment | null;
        return this.normalizeStatus(payment);
      }
      if (orderId) {
        const response = await this.client.request({
          method: "GET",
          path: `/orders/${orderId}/payments`,
          keyId: creds.keyId,
          keySecret: creds.keySecret,
        });
        const body = asRecord(response.json);
        const items = Array.isArray(body?.items) ? body.items : [];
        const captured = items
          .map((row) => asRecord(row) as RazorpayPayment | null)
          .find((row) => row?.status === "captured");
        if (captured) return this.normalizeStatus(captured);
        const latest = items[0] ? (asRecord(items[0]) as RazorpayPayment | null) : null;
        return this.normalizeStatus(latest);
      }
      return { status: "PENDING" as const };
    } catch (error) {
      if (error instanceof RazorpayProviderError && error.kind === "timeout") {
        return { status: "PENDING" as const };
      }
      throw mapRazorpayClientError(error);
    }
  }

  /**
   * Verifies X-Razorpay-Signature against the exact raw webhook bytes, then normalizes the event.
   * Called by the public webhook route before inbox insert. AUTHORIZED is not captured.
   */
  async verifyWebhook(input: {
    headers: Record<string, string | undefined>;
    rawBody: Buffer;
    secret: Buffer;
    providerAccountId: string;
  }): Promise<{ ok: true; normalized: NormalizedPaymentEvent } | { ok: false; reason: string }> {
    const provided = input.headers["x-razorpay-signature"];
    if (typeof provided !== "string" || provided.length === 0) {
      return { ok: false, reason: "missing signature" };
    }
    const expected = hmacSha256Hex(input.secret, input.rawBody);
    if (!timingSafeEqualHex(expected, provided)) {
      return { ok: false, reason: "invalid signature" };
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(input.rawBody.toString("utf8")) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: "invalid json" };
    }
    const entity = paymentEntity(body);
    if (!entity?.id || typeof entity.amount !== "number") {
      return { ok: false, reason: "incomplete event" };
    }
    const currency = typeof entity.currency === "string" ? entity.currency : "INR";
    if (currency !== "INR") return { ok: false, reason: "unsupported currency" };
    const eventType = typeof body.event === "string" ? body.event : "payment.unknown";
    const providerStatus = typeof entity.status === "string" ? entity.status : "";
    const status = this.mapProviderStatus(eventType, providerStatus);
    const amountPaise = BigInt(entity.amount);
    const providerPaymentId = String(entity.id);
    const providerOrderId = typeof entity.order_id === "string" ? entity.order_id : undefined;
    const headerEventId = input.headers["x-razorpay-event-id"];
    const eventId =
      typeof headerEventId === "string" && headerEventId.length > 0
        ? headerEventId
        : typeof body.id === "string" && body.id.length > 0
          ? body.id
          : fallbackWebhookEventId({
              provider: this.name,
              providerAccountId: input.providerAccountId,
              providerPaymentId,
              status,
              amountPaise,
              eventType,
            });
    return {
      ok: true,
      normalized: {
        eventId,
        provider: this.name,
        providerAccountId: input.providerAccountId,
        providerPaymentId,
        providerOrderId,
        status,
        amountPaise,
        eventType,
        payloadSanitized: {
          eventType,
          providerPaymentId,
          providerOrderId,
          status,
          amountPaise: amountPaise.toString(),
        },
      },
    };
  }

  private mapProviderStatus(
    eventType: string,
    providerStatus: string,
  ): "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED" {
    if (providerStatus === "captured" || eventType === "payment.captured") return "SUCCEEDED";
    if (eventType === "payment.failed" || providerStatus === "failed") return "FAILED";
    return "PENDING";
  }

  private normalizeStatus(payment: RazorpayPayment | null): {
    status: "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
    amountPaise?: bigint;
  } {
    if (!payment) return { status: "PENDING" };
    if (payment.status === "captured") {
      return { status: "SUCCEEDED", amountPaise: BigInt(payment.amount) };
    }
    if (payment.status === "failed") return { status: "FAILED", amountPaise: BigInt(payment.amount) };
    return { status: "PENDING", amountPaise: BigInt(payment.amount) };
  }
}

/** HMAC helper for Razorpay webhook tests. Uses the same raw-body bytes the adapter verifies. */
export function signRazorpayWebhook(secret: Buffer, rawBody: string): string {
  return hmacSha256Hex(secret, rawBody);
}
