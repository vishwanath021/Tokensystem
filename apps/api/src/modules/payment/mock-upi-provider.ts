import { hmacSha256Hex, timingSafeEqualHex } from "../../lib/crypto.js";
import { newId as uuid } from "../../lib/ids.js";
import type { MockProviderStatePort } from "./mock-provider-state.js";
import {
  fallbackWebhookEventId,
  type CreatePaymentInput,
  type NormalizedPaymentEvent,
  type PaymentProvider,
  type UpiAction,
} from "./provider.js";

export const MOCK_UPI_TTL_MS = 15 * 60 * 1000;

/** In-process MOCK UPI adapter backed by durable mock_payment_provider_state. Phase 7 adds Razorpay beside this port. */
export class MockUpiPaymentProvider implements PaymentProvider {
  readonly name = "MOCK_UPI";

  constructor(private readonly state: MockProviderStatePort) {}

  async createPayment(input: CreatePaymentInput) {
    const providerPaymentId = `mockpay_${uuid().replaceAll("-", "").slice(0, 20)}`;
    await this.state.put({
      providerAccountId: input.providerAccountId,
      providerPaymentId,
      amountPaise: input.amount.paise,
      status: "PENDING",
    });
    const expiresAt = new Date(Date.now() + MOCK_UPI_TTL_MS).toISOString();
    const action: UpiAction = {
      type: "QR",
      qrPayload: `MOCK-UPI:${providerPaymentId}:${input.amount.paise.toString()}`,
      expiresAt,
    };
    return { providerPaymentId, providerOrderId: input.paymentId, action };
  }

  async getPaymentStatus(ref: { providerAccountId: string; providerPaymentId?: string }) {
    if (!ref.providerPaymentId) {
      return { status: "PENDING" as const };
    }
    const row = await this.state.get(ref.providerAccountId, ref.providerPaymentId);
    return {
      status: row?.status ?? "PENDING",
      amountPaise: row?.amountPaise,
    };
  }

  async setStatus(
    providerAccountId: string,
    providerPaymentId: string,
    status: "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED",
    amountPaise?: bigint,
  ) {
    const existing = await this.state.get(providerAccountId, providerPaymentId);
    const next = {
      providerAccountId,
      providerPaymentId,
      amountPaise: amountPaise ?? existing?.amountPaise ?? 0n,
      status,
    };
    await this.state.put(next);
    return next;
  }

  verifyWebhook(input: {
    headers: Record<string, string | undefined>;
    rawBody: Buffer;
    secret: Buffer;
    providerAccountId: string;
  }): Promise<{ ok: true; normalized: NormalizedPaymentEvent } | { ok: false; reason: string }> {
    const provided = input.headers["x-mock-signature"];
    if (typeof provided !== "string" || provided.length === 0) {
      return Promise.resolve({ ok: false, reason: "missing signature" });
    }
    const expected = hmacSha256Hex(input.secret, input.rawBody.toString("utf8"));
    if (!timingSafeEqualHex(expected, provided)) {
      return Promise.resolve({ ok: false, reason: "invalid signature" });
    }
    let body: {
      eventId?: string;
      eventType?: string;
      providerPaymentId?: string;
      status?: string;
      amountPaise?: string;
    };
    try {
      body = JSON.parse(input.rawBody.toString("utf8")) as typeof body;
    } catch {
      return Promise.resolve({ ok: false, reason: "invalid json" });
    }
    const status = body.status;
    if (status !== "PENDING" && status !== "SUCCEEDED" && status !== "FAILED" && status !== "CANCELLED") {
      return Promise.resolve({ ok: false, reason: "invalid status" });
    }
    if (!body.providerPaymentId || !body.amountPaise) {
      return Promise.resolve({ ok: false, reason: "incomplete event" });
    }
    const amountPaise = BigInt(body.amountPaise);
    const eventType = body.eventType ?? `payment.${status.toLowerCase()}`;
    const eventId =
      typeof body.eventId === "string" && body.eventId.length > 0
        ? body.eventId
        : fallbackWebhookEventId({
            provider: this.name,
            providerAccountId: input.providerAccountId,
            providerPaymentId: body.providerPaymentId,
            status,
            amountPaise,
            eventType,
          });
    return Promise.resolve({
      ok: true,
      normalized: {
        eventId,
        provider: this.name,
        providerAccountId: input.providerAccountId,
        providerPaymentId: body.providerPaymentId,
        status,
        amountPaise,
        eventType,
        payloadSanitized: {
          eventType,
          providerPaymentId: body.providerPaymentId,
          status,
          amountPaise: body.amountPaise,
        },
      },
    });
  }
}

export function signMockWebhook(secret: Buffer, body: unknown): { rawBody: string; signature: string } {
  const rawBody = JSON.stringify(body);
  return { rawBody, signature: hmacSha256Hex(secret, rawBody) };
}
