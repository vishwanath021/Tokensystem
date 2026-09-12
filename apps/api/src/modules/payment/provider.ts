import { sha256Hex } from "../../lib/crypto.js";

export type Money = { currency: "INR"; paise: bigint };

export type UpiAction =
  | { type: "QR"; qrPayload: string; expiresAt: string }
  | { type: "INTENT_URL"; url: string; expiresAt: string }
  | { type: "CHECKOUT"; publicCredentialRef: string; sessionId: string; expiresAt: string };

export interface CreatePaymentInput {
  paymentId: string;
  orderId: string;
  organizationId: string;
  locationId: string;
  providerAccountId: string;
  amount: Money;
  method: "UPI";
  description: string;
  idempotencyKey: string;
  returnUrls: { success: string; failure: string };
}

export interface NormalizedPaymentEvent {
  eventId: string;
  provider: string;
  providerAccountId: string;
  providerPaymentId: string;
  providerOrderId?: string;
  status: "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
  amountPaise: bigint;
  eventType: string;
  payloadSanitized: unknown;
}

export interface PaymentProvider {
  readonly name: string;
  createPayment(input: CreatePaymentInput): Promise<{
    providerPaymentId: string;
    providerOrderId?: string;
    action: UpiAction;
  }>;
  getPaymentStatus(ref: {
    organizationId?: string;
    providerAccountId: string;
    providerPaymentId?: string;
    providerOrderId?: string;
  }): Promise<{ status: "PENDING" | "SUCCEEDED" | "FAILED" | "CANCELLED"; amountPaise?: bigint }>;
  findCreatedOrder?(input: CreatePaymentInput): Promise<{
    providerPaymentId: string;
    providerOrderId?: string;
    action: UpiAction;
  } | null>;
  verifyWebhook(input: {
    headers: Record<string, string | undefined>;
    rawBody: Buffer;
    secret: Buffer;
    providerAccountId: string;
  }): Promise<{ ok: true; normalized: NormalizedPaymentEvent } | { ok: false; reason: string }>;
}

export function fallbackWebhookEventId(input: {
  provider: string;
  providerAccountId: string;
  providerPaymentId: string;
  status: string;
  amountPaise: bigint;
  eventType: string;
}): string {
  return sha256Hex(
    [
      input.provider,
      input.providerAccountId,
      input.providerPaymentId,
      input.status,
      input.amountPaise.toString(),
      input.eventType,
    ].join("|"),
  );
}
