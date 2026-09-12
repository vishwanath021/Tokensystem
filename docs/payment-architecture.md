# Payment Architecture

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [ADR 0005](./adr/0005-payment-provider-port.md), [ADR 0013](./adr/0013-checkout-finalization-orchestrator.md), [ADR 0014](./adr/0014-provider-accounts.md), [order-lifecycle.md](./order-lifecycle.md)

## 1. Goal

Collect money for an order without coupling the order domain to any PSP SDK. Confirm money **only** on the server. Survive duplicate webhooks, retries, late captures after expiry, and clients that lie.

**One authoritative finalizer:** `PaymentFinalizationService.finalizeCapturedPayment(paymentId)`.

Ordering, Payment, Token, and Kitchen do not call each other to complete a paid order.

## 2. Payment state machine

```mermaid
stateDiagram-v2
  [*] --> CREATED : openAttempt
  CREATED --> PENDING : providerSessionCreated_or_cashWait
  CREATED --> FAILED : providerCreateFailed

  PENDING --> SUCCEEDED : finalizeCapturedPayment
  PENDING --> FAILED : providerFailed_or_expired
  PENDING --> CANCELLED : orderCancelledUnpaid
  PENDING --> SUCCEEDED_DUPLICATE : secondCaptureWhileWinnerExists

  FAILED --> PENDING : retryNewAttempt_afterTerminal
  FAILED --> CANCELLED : giveUp

  SUCCEEDED --> REFUND_PENDING : refundRequested
  REFUND_PENDING --> PARTIALLY_REFUNDED : partialOk
  REFUND_PENDING --> REFUNDED : fullOk
  REFUND_PENDING --> SUCCEEDED : refundFailed_keepCapture

  PARTIALLY_REFUNDED --> REFUND_PENDING : anotherRefund
  PARTIALLY_REFUNDED --> REFUNDED : remainingRefunded

  SUCCEEDED_DUPLICATE --> REFUND_PENDING : opsRefund
  SUCCEEDED --> [*]
  REFUNDED --> [*]
  CANCELLED --> [*]
```

| Status | Meaning |
|---|---|
| `CREATED` | Row exists, provider not contacted |
| `PENDING` | UPI session live, or cash waiting at counter |
| `SUCCEEDED` | **Winning** server-verified capture (at most one per order) |
| `SUCCEEDED_DUPLICATE` | Provider reported a second capture; **refund required**; does not allocate a second token |
| `FAILED` | Provider or timeout |
| `CANCELLED` | Abandoned without capture |
| `REFUND_PENDING` / `PARTIALLY_REFUNDED` / `REFUNDED` | Refund lifecycle |

Cash uses the same machine. Cashier “received cash” is a verified capture event (actor `STAFF`), then the **same** `finalizeCapturedPayment`.

There is **no** `CASH_PENDING` order status. Cash = Payment `PENDING` + method `CASH` + Order `AWAITING_PAYMENT`.

Live attempts: statuses `CREATED` and `PENDING` are **live**. At most one live attempt per order (database partial unique).

## 3. PaymentProvider port

Domain and application depend only on this port. SDKs live in adapters.

```typescript
// DOCUMENTATION SKETCH — not application source

type Money = { currency: 'INR'; paise: bigint };

interface CreatePaymentInput {
  paymentId: string;
  orderId: string;
  organizationId: string;
  locationId: string;
  amount: Money;
  method: 'UPI';
  description: string;
  idempotencyKey: string; // payments.id or payments.idempotency_key
  customer?: { phone?: string };
  returnUrls: { success: string; failure: string };
}

type UpiAction =
  | { type: 'QR'; qrPayload: string; expiresAt: string }
  | { type: 'INTENT_URL'; url: string; expiresAt: string }
  | { type: 'CHECKOUT'; publicCredentialRef: string; sessionId: string; expiresAt: string };
  // CHECKOUT must NOT carry provider-specific option bags (no Razorpay.js payload).

interface NormalizedPaymentEvent {
  eventId: string; // native id or account-scoped hash — see §5; inbox unique is (providerAccountId, eventId)
  provider: string;
  providerAccountId: string;
  providerPaymentId: string;
  providerOrderId?: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  amountPaise: bigint;
  eventType: string; // provider's type, for logs
  payloadSanitized: unknown;
}

interface PaymentProvider {
  readonly name: string;

  createPayment(input: CreatePaymentInput): Promise<{
    providerPaymentId: string;
    providerOrderId?: string;
    action: UpiAction;
  }>;

  getPaymentStatus(ref: {
    providerPaymentId?: string;
    providerOrderId?: string;
  }): Promise<{ status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED'; rawCode?: string; amountPaise?: bigint }>;

  verifyWebhook(input: {
    headers: Record<string, string | undefined>;
    rawBody: Buffer;
    secret: Buffer; // loaded via secret_ref for THIS provider_account
  }): Promise<{ ok: true; normalized: NormalizedPaymentEvent } | { ok: false; reason: string }>;

  refundPayment(input: {
    providerPaymentId: string;
    refundId: string;
    amount: Money;
    idempotencyKey: string;
    reason: string;
  }): Promise<{ providerRefundId: string; status: 'PENDING' | 'SUCCEEDED' | 'FAILED' }>;
}
```

`getPaymentProvider(providerAccount)` returns the adapter. Secrets come from a secret manager via `provider_accounts.secret_ref`, never from the client and never as plaintext columns.

## 4. Provider accounts

See [database-design.md](./database-design.md) `provider_accounts` and [ADR 0014](./adr/0014-provider-accounts.md).

- Organization default account: `location_id` null.
- Location override: `location_settings.provider_account_id` → that row (must belong to the same org).
- If unset, inherit the org default for the location’s selected provider type (`UPI`).
- Webhook URL: `/webhooks/payments/{opaqueAccountPublicId}` — **not** the organization UUID.
- After signature verify with **that** account’s secret: `payment.organization_id` **must** equal `provider_account.organization_id`. Mismatch → reject, alert, do not 200 as success.

## 5. Deterministic webhook event id (H12)

`NormalizedPaymentEvent.eventId` is computed in the adapter. **Inbox uniqueness is always `(provider_account_id, eventId)`**, even when the provider supplies a native event id. Do not assume event ids or payment ids are unique across merchant accounts.

1. If the provider supplies a stable event id, `eventId` = that native id **as received** (not globally prefixed). Dedup still uses `provider_account_id`.
2. Else:

```text
eventId = sha256(
  provider + "|" +
  providerAccountId + "|" +
  providerPaymentId + "|" +
  status + "|" +
  amountPaise + "|" +
  eventType
)
```

**Do not** hash only `providerPaymentId`. A later `SUCCEEDED` after an earlier `PENDING` must be a **different** `eventId`. **Do** include `providerAccountId` so two merchants cannot collide in the fallback namespace.

`PENDING` / `FAILED` / `SUCCEEDED` for the same payment are distinct inbox rows. Finalize is idempotent on the payment/order, not on “first event wins.”

Load the payment as `(provider_account_id, provider_payment_id)` after the webhook URL has resolved the account.

## 6. Automatic UPI flow

```mermaid
sequenceDiagram
  participant P as Provider
  participant W as Webhook adapter
  participant A as ProviderAccount
  participant F as PaymentFinalizationService
  participant DB as PostgreSQL
  participant O as Outbox worker

  P->>W: HTTP POST webhook
  W->>A: Resolve opaque account id
  W->>W: verifyWebhook(rawBody, account.secret)
  W->>F: finalizeCapturedPayment(paymentId)
  F->>DB: BEGIN
  F->>DB: SET LOCAL app.organization_id
  F->>DB: INSERT inbox_events (eventId)
  F->>DB: LOCK order then payments
  F->>DB: Payment.markSucceeded
  F->>DB: Order.confirm / reopen if expired
  F->>DB: Token.allocate
  F->>DB: Outbox.append OrderConfirmed
  Note over F,DB: Superseded by Phase 4/5: no kitchen tasks / print jobs in finalize
  F->>DB: Audit + Outbox.append
  F->>DB: COMMIT
  F-->>W: finalized
  W-->>P: HTTP 200
  O->>O: SKIP LOCKED claim
  O-->>O: realtime / notify / print I/O
```

Client `placeOrder` (before the webhook):

```text
CheckoutService.placeOrder
  → Order AWAITING_PAYMENT + Payment CREATED/PENDING (one live attempt)
  → commit
  → PaymentProvider.createPayment   (no tenant TX held)
  → store provider ids
  → return { orderId, paymentId, action, orderAccessToken }
```

Real PSP (Razorpay) create is **TX1 reserve → network → TX2 attach**. A create timeout after the request is sent marks provider-create `UNCERTAIN`, not paid. Retry looks up by deterministic receipt before another `POST /orders`. `UNCERTAIN` never confirms the order. Webhook and reconciliation remain authoritative. `PaymentFinalizationService.finalizeCapturedPayment` is the only successful-payment writer.

Razorpay **API key secret** (`secret_ref`) and **webhook signing secret** (`webhook_secret_ref`) are separate. Razorpay webhooks must not fall back to the API key secret.

### Critical rules

1. Never trust frontend payment success.
2. Never allocate a token except inside `finalizeCapturedPayment`.
3. Never send the kitchen an unpaid order.
4. HTTP 200 only after finalize **committed** (or verified already-finalized).
5. Webhook amount must match `payments.amount_paise`.
6. A verified capture must never remain without a fulfillment path.

## 7. Webhook acknowledgement safety (C2)

```text
1. Resolve provider_accounts by opaque URL id. Unknown → 404.
2. Load webhook secret (`webhook_secret_ref` for Razorpay; mock may use `secret_ref`). verifyWebhook(raw body, secret). Invalid → 400/401. Do not 200.
3. Bind TenantContext from the account. Reject if later payment.org ≠ account.org.
4. BEGIN transaction
   SET LOCAL app.organization_id
   INSERT inbox_events (provider_account_id, provider_event_id, organization_id, provider)
     ON unique violation:
       wait is not needed if first txn still open — second INSERT blocks on the unique row.
       After the other commits or this insert fails:
         if payment SUCCEEDED (or SUCCEEDED_DUPLICATE recorded) AND order is CONFIRMED or later
            (or EXPIRED/CANCELLED with a successful reopen already applied — i.e. CONFIRMED+)
            → COMMIT nothing / ROLLBACK and HTTP 200
         else → ROLLBACK and HTTP 5xx (provider must retry)
   LOCK order FOR UPDATE
   LOCK payments for that order FOR UPDATE
   Amount check; org match check
   PaymentFinalizationService body (same transaction)
   COMMIT
5. HTTP 200
```

If `normalized.status` is `FAILED` or `CANCELLED` (not a capture): same inbox + locks; mark the **live** attempt `FAILED`/`CANCELLED` if still live; **do not** confirm the order; commit; 200. Duplicate of an already-FAILED event: 200. A later distinct `SUCCEEDED` eventId still runs finalize (C1).

| Scenario | Response |
|---|---|
| Duplicate **while first attempt is processing** | Second request **blocks** on inbox unique or payment/order row lock, then sees finalized state → 200. If first **rolls back**, second proceeds and finalizes. |
| Duplicate **after successful finalize** | Unique inbox **or** already CONFIRMED → 200, no second token. Kitchen provision remains idempotent. |
| Duplicate **after previous transaction rolled back** | Inbox row gone (it lived in the rolled-back txn) → process fully again. |
| **Crash before commit** | Provider retries (no 200). Inbox not visible. Full retry. |
| **Crash after commit, before HTTP 200** | Provider retries. Duplicate path → 200. Outbox/print unique keys hold. |
| Provider resend of same event | 200 only if finalized. |
| Provider resend of new event (`FAILED` then `SUCCEEDED`) | Different `eventId`. `SUCCEEDED` runs finalize. |

**Never** treat “inbox unique violation” as 200 without reading payment + order terminal state.

Invalid signature / wrong account / org mismatch: **4xx**, not 200.

## 8. Reconciliation worker (required)

Not optional ops.

| Item | Rule |
|---|---|
| Who | `PaymentReconciliationWorker` in the API image (`node dist/worker.js` or in-process loop) |
| Selects | Digital payments in `CREATED`/`PENDING` with `provider_payment_id` NOT NULL and `created_at < now() - threshold` (location/org default: 2 minutes) |
| Action | `PaymentProvider.getPaymentStatus`. If `SUCCEEDED` and amount matches → `finalizeCapturedPayment`. If `FAILED`/`CANCELLED` → mark attempt failed (order stays `AWAITING_PAYMENT` until TTL). |
| Also selects | `SUCCEEDED` payments whose order is not `CONFIRMED+` (should be empty; if found, call finalize — C1 safety net) |
| Also selects | `SUCCEEDED_DUPLICATE` without a `refunds` row → alert `DOUBLE_CAPTURE_DETECTED` |
| Locking | Same `finalizeCapturedPayment` locks |
| Metrics | `reconciliation_runs`, `late_finalizes`, `double_captures` |

## 9. `finalizeCapturedPayment` matrix (C1)

Caller has already authenticated (webhook signature, poller system, or cashier permission).

| Order status | Payment observation | Result |
|---|---|---|
| `AWAITING_PAYMENT` | Verified capture, amounts match | Mark winning `SUCCEEDED`; confirm order; token; durable `OrderConfirmed`; audit `PAYMENT_FINALIZED`. **Superseded by Phase 4/5:** no kitchen tasks or print jobs in this transaction. |
| `EXPIRED` | Verified capture; order **never** confirmed | **Reopen** to `CONFIRMED`; same fulfillment; audit `UNEXPIRE_ON_CAPTURE`. |
| `CANCELLED` (unpaid timeout / customer abandon, never confirmed) | Verified capture | **Reopen** to `CONFIRMED`; same fulfillment; audit `UNCANCEL_ON_CAPTURE`. |
| `CONFIRMED` or later (`ACCEPTED`…`COMPLETED`) | Duplicate callback / poll | No-op fulfillment. 200. If this capture is a **different** `provider_payment_id` than the winner → `SUCCEEDED_DUPLICATE` + `DOUBLE_CAPTURE_DETECTED` (see §11). |
| `COMPLETED` | Duplicate | No-op. 200. |
| Any | Capture amount ≠ `payments.amount_paise` | Fail closed; alert; do not confirm. 5xx if we want retry after ops, else 4xx + pager. |
| `CANCELLED` after a **prior** confirm (manager cancel of a paid order) | New capture | Must not reopen for cooking. `SUCCEEDED_DUPLICATE` / refund. |
| Winning payment `REFUNDED` / `REFUND_PENDING` | Duplicate SUCCEEDED webhook | No-op on order. Do not cook again. |

**Invariant:** a verified winning capture always has a path to exactly one token and ≥1 required kitchen task, unless the order was already fulfilled or deliberately cancelled **after** confirm (then refund, do not recook).

## 10. Cash lifecycle

```mermaid
sequenceDiagram
  participant C as Customer
  participant K as Kiosk / mobile
  participant API as CheckoutService
  participant Cash as Cashier
  participant F as PaymentFinalizationService

  C->>K: Place CASH
  K->>API: placeOrder method=CASH
  API-->>K: orderNumber, orderAccessToken, pay at counter
  Note over API: Order AWAITING_PAYMENT, Payment PENDING MANUAL
  C->>Cash: Pays cash
  Cash->>F: confirmCash(paymentId) + staff permission
  F->>F: same finalizeCapturedPayment
  F-->>Cash: token
  F-->>K: realtime (if still open with access token)
```

- Permission: `payment.cash_confirm`
- Amount defaults to order total; over/under requires explicit override + audit
- Idempotent on `paymentId`
- `placeAndTakeCash` (cashier channel): Checkout + mark cash received + `finalizeCapturedPayment` in **one request**, still two domain steps, same locks
- Unpaid cash expires via `OrderExpiryService` with the **same** `FOR UPDATE` as finalize (H8)

## 11. One successful payment and one live attempt (C3, H7)

Documentation SQL (not a Phase 0 migration):

```sql
-- DOCUMENTATION EXAMPLE ONLY
CREATE UNIQUE INDEX payments_one_succeeded_per_order
  ON payments (order_id)
  WHERE status = 'SUCCEEDED';

CREATE UNIQUE INDEX payments_one_live_attempt_per_order
  ON payments (order_id)
  WHERE status IN ('CREATED', 'PENDING');

CREATE UNIQUE INDEX payments_provider_payment_per_account
  ON payments (provider_account_id, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;
```

`SUCCEEDED_DUPLICATE` is **not** in the first index, so a second capture can be stored.

| Client action | Behavior |
|---|---|
| Retry `placeOrder` same idempotency key | Original order + same live payment |
| Retry `createPayment` for same `paymentId` | Same provider idempotency key |
| “Pay again” while `PENDING` | **Reuse** the live row; do not insert |
| New attempt | Allowed only if there is **no** `SUCCEEDED` winner and no live row (prior attempt `FAILED` or `CANCELLED` only). Never start UPI/cash after a winning capture. |
| Concurrent two inserts of `PENDING` | One wins unique index; the other errors and loads the winner |

### Second successful capture

If the provider reports a capture whose `provider_payment_id` is **not** the winning payment:

1. Insert/update that row as `SUCCEEDED_DUPLICATE` (or insert a new row in that status).
2. Emit outbox `DoubleCaptureDetected`.
3. Open ops visibility: `DOUBLE_CAPTURE_DETECTED` (metric + cashier/admin queue).
4. Do **not** allocate a second token. Kitchen provisioning is idempotent and must not create duplicate tasks.
5. Require refund via Payment port (`refundPayment`) or recorded manual refund.

Never ignore money.

## 12. Payment-to-order atomicity

| Scenario | Design |
|---|---|
| Payment succeeds, DB finalize fails | No 200 (webhook) or reconciliation retries. Inbox rolled back. |
| Webhook twice | §7 |
| Customer closes screen | Access token in sessionStorage; poll `GET /orders/current` with that token. Cashier search is privileged fallback. |
| Server restart during webhook | §7 crash table |
| Token insert fails | Finalize rolls back. Retry. Never SUCCEEDED without token for a first-time confirm. |
| Kitchen task insert fails | Same rollback. Confirm requires ≥1 required task. |
| Print **row** insert fails | Finalize rolls back and retries (idempotent). This is not “printer offline.” |
| Printer **I/O** fails | After commit. Jobs stay QUEUED. Order stays CONFIRMED. |
| Kitchen/realtime notify fails | Tasks already in DB. KDS refetch. |

Do **not** write `SUCCEEDED` in one transaction and token in another.

## 13. Client protocol

```text
placeOrder (Idempotency-Key)
  → { orderId, paymentId, action, orderAccessToken }

GET  /customer/orders/current     Authorization: OrderAccess <token>
GET  /customer/payments/current   same
WS   subscribe with same token    Payment/Order events for THAT order only

Cashier: search by order_number (privileged)
```

**Removed:** `GET /devices/me/latest-order`.

Kiosk timeout copy: “If money was deducted, do not pay again. Show this order number to the counter.” Counter uses staff search.

## 14. Refunds

- Port `refundPayment`.
- Local `refunds` row first (`PENDING`) including **`provider`** column, then provider call.
- Cash refunds: `provider = MANUAL`; manager records cash returned; audit required.
- Ordering does not call PSP SDKs.

## 15. Static restaurant UPI QR

Unchanged product decision: a laminated PhonePe/GPay/Paytm QR **cannot** be mapped automatically. V1 = dynamic PSP UPI + cash. See original analysis in §16 of the first edition — still valid:

1. Static VPA: no webhook.
2. PSP dynamic QR / intent: yes.
3. Manual “I saw their UPI screen”: later, audited, not default.
4. Do not claim the wall QR confirms app orders.

## 16. Observability

Log: `correlationId`, `requestId`, `organizationId`, `locationId`, `deviceId`, `orderId`, `paymentId`, `providerAccountId`, `providerPaymentId`, `eventId`.

Metrics: payment success %, create/confirm latency, webhook invalid signature, webhook duplicate, amount mismatch, late finalize after expiry, `DOUBLE_CAPTURE_DETECTED`, reconciliation lag.

Never log secrets or raw webhook bodies.
