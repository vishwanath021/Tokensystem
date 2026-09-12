import type { RazorpayClient, RazorpayOrder, RazorpayPayment, RazorpayRequest } from "./razorpay-client.js";
import { RazorpayProviderError } from "./razorpay-client.js";

interface StoredOrder extends RazorpayOrder {
  payments: RazorpayPayment[];
}

/** In-memory Razorpay REST stand-in for tests. Honors Idempotency-Key on POST /orders. */
export class MemoryRazorpayClient implements RazorpayClient {
  private readonly orders = new Map<string, StoredOrder>();
  private readonly idempotent = new Map<string, RazorpayOrder>();
  private seq = 0;
  nextError: RazorpayProviderError | null = null;
  timeoutNext = false;
  timeoutAfterCreate = false;
  delayMs = 0;
  createPostCount = 0;
  onRequest: ((input: RazorpayRequest) => void) | null = null;

  reset() {
    this.orders.clear();
    this.idempotent.clear();
    this.nextError = null;
    this.timeoutNext = false;
    this.timeoutAfterCreate = false;
    this.delayMs = 0;
    this.createPostCount = 0;
    this.onRequest = null;
  }

  /** Marks an order's payment captured. Used by Phase 7 webhook/reconciliation tests. */
  captureOrder(orderId: string, amount?: number, paymentId?: string) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`unknown order ${orderId}`);
    const payment: RazorpayPayment = {
      id: paymentId ?? `pay_mem_${++this.seq}`,
      order_id: orderId,
      amount: amount ?? order.amount,
      currency: "INR",
      status: "captured",
    };
    order.payments = [payment];
    return payment;
  }

  authorizeOrder(orderId: string, amount?: number) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`unknown order ${orderId}`);
    const payment: RazorpayPayment = {
      id: `pay_mem_${++this.seq}`,
      order_id: orderId,
      amount: amount ?? order.amount,
      currency: "INR",
      status: "authorized",
    };
    order.payments = [payment];
    return payment;
  }

  failOrder(orderId: string) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`unknown order ${orderId}`);
    const payment: RazorpayPayment = {
      id: `pay_mem_${++this.seq}`,
      order_id: orderId,
      amount: order.amount,
      currency: "INR",
      status: "failed",
    };
    order.payments = [payment];
    return payment;
  }

  async request(input: RazorpayRequest) {
    this.onRequest?.(input);
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    if (this.timeoutNext) {
      this.timeoutNext = false;
      throw new RazorpayProviderError("provider timeout", "timeout");
    }
    if (this.nextError) {
      const error = this.nextError;
      this.nextError = null;
      throw error;
    }
    if (input.method === "POST" && input.path === "/orders") {
      this.createPostCount += 1;
      if (input.idempotencyKey && this.idempotent.has(input.idempotencyKey)) {
        if (this.timeoutAfterCreate) {
          this.timeoutAfterCreate = false;
          throw new RazorpayProviderError("provider timeout", "timeout");
        }
        return { status: 200, json: this.idempotent.get(input.idempotencyKey) };
      }
      const body = (input.body ?? {}) as { amount?: number; currency?: string; receipt?: string };
      const order: StoredOrder = {
        id: `order_mem_${++this.seq}`,
        amount: Number(body.amount),
        currency: body.currency ?? "INR",
        receipt: body.receipt,
        status: "created",
        payments: [],
      };
      this.orders.set(order.id, order);
      if (input.idempotencyKey) this.idempotent.set(input.idempotencyKey, order);
      if (this.timeoutAfterCreate) {
        this.timeoutAfterCreate = false;
        throw new RazorpayProviderError("provider timeout", "timeout");
      }
      return { status: 200, json: order };
    }
    const queryMatch = input.path.match(/^\/orders\?(.*)$/);
    if (input.method === "GET" && queryMatch) {
      const params = new URLSearchParams(queryMatch[1]);
      const receipt = params.get("receipt");
      const items = [...this.orders.values()].filter((row) => !receipt || row.receipt === receipt).slice(0, 5);
      return { status: 200, json: { items, count: items.length } };
    }
    const orderMatch = input.path.match(/^\/orders\/([^/?]+)$/);
    if (input.method === "GET" && orderMatch) {
      const order = this.orders.get(orderMatch[1]!);
      return order ? { status: 200, json: order } : { status: 404, json: { error: { description: "not found" } } };
    }
    const paymentsMatch = input.path.match(/^\/orders\/([^/]+)\/payments$/);
    if (input.method === "GET" && paymentsMatch) {
      const order = this.orders.get(paymentsMatch[1]!);
      return { status: 200, json: { items: order?.payments ?? [] } };
    }
    const payMatch = input.path.match(/^\/payments\/([^/]+)$/);
    if (input.method === "GET" && payMatch) {
      for (const order of this.orders.values()) {
        const payment = order.payments.find((row) => row.id === payMatch[1]);
        if (payment) return { status: 200, json: payment };
      }
      return { status: 404, json: { error: { description: "not found" } } };
    }
    return { status: 404, json: { error: { description: "unknown path" } } };
  }
}
