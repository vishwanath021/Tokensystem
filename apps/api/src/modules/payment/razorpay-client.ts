import { paymentError } from "./payment-errors.js";

export const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";
export const RAZORPAY_HTTP_TIMEOUT_MS = 8_000;

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  receipt?: string;
  status: string;
}

export interface RazorpayPayment {
  id: string;
  order_id?: string;
  amount: number;
  currency: string;
  status: string;
}

export interface RazorpayRequest {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  idempotencyKey?: string;
  keyId: string;
  keySecret: string;
  timeoutMs?: number;
}

export interface RazorpayClient {
  request(input: RazorpayRequest): Promise<{ status: number; json: unknown }>;
}

export class RazorpayProviderError extends Error {
  constructor(
    message: string,
    readonly kind: "timeout" | "unavailable" | "invalid_response" | "configuration",
  ) {
    super(message);
    this.name = "RazorpayProviderError";
  }
}

/** Maps a Razorpay HTTP/client failure to a customer-safe payment error. Called by create/reconcile. */
export function mapRazorpayClientError(error: unknown) {
  if (error instanceof RazorpayProviderError) {
    if (error.kind === "timeout") return paymentError("PAYMENT_PROVIDER_TIMEOUT", "Payment provider timed out");
    if (error.kind === "configuration") {
      return paymentError("PAYMENT_PROVIDER_CONFIGURATION_INVALID", "Payment provider is not configured");
    }
    if (error.kind === "invalid_response") {
      return paymentError("PAYMENT_PROVIDER_RESPONSE_INVALID", "Payment provider returned an invalid response");
    }
    return paymentError("PAYMENT_PROVIDER_UNAVAILABLE", "Payment provider is unavailable");
  }
  return paymentError("PAYMENT_PROVIDER_UNAVAILABLE", "Payment provider is unavailable");
}

/** Official Razorpay REST client. Called only from RazorpayPaymentProvider. Never logs secrets. */
export function createFetchRazorpayClient(fetchImpl: typeof fetch = fetch): RazorpayClient {
  return {
    async request(input) {
      const timeoutMs = input.timeoutMs ?? RAZORPAY_HTTP_TIMEOUT_MS;
      const headers: Record<string, string> = {
        authorization: `Basic ${Buffer.from(`${input.keyId}:${input.keySecret}`, "utf8").toString("base64")}`,
        accept: "application/json",
      };
      if (input.body !== undefined) headers["content-type"] = "application/json";
      if (input.idempotencyKey) headers["idempotency-key"] = input.idempotencyKey;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const started = Date.now();
      try {
        const response = await fetchImpl(`${RAZORPAY_API_BASE}${input.path}`, {
          method: input.method,
          headers,
          body: input.body === undefined ? undefined : JSON.stringify(input.body),
          signal: controller.signal,
        });
        const json = await response.json().catch(() => null);
        void started;
        if (json === null && response.status >= 200 && response.status < 300) {
          throw new RazorpayProviderError("empty provider response", "invalid_response");
        }
        return { status: response.status, json };
      } catch (error) {
        if (error instanceof RazorpayProviderError) throw error;
        if (error instanceof Error && error.name === "AbortError") {
          throw new RazorpayProviderError("provider timeout", "timeout");
        }
        throw new RazorpayProviderError("provider unavailable", "unavailable");
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
