# Order Lifecycle

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [payment-architecture.md](./payment-architecture.md), [token-design.md](./token-design.md), [kitchen-architecture.md](./kitchen-architecture.md), [ADR 0013](./adr/0013-checkout-finalization-orchestrator.md)

Order status is a **formal state machine**. Payment status is a **separate** machine. Kitchen task status is a third.

**Authoritative paid-order writer:** `PaymentFinalizationService.finalizeCapturedPayment(paymentId)`.  
Ordering does not mark payments succeeded. Payment does not confirm orders. **Superseded by Phase 4/5 / [ADR 0018](./adr/0018-kitchen-provisioning-downstream.md):** Kitchen does not create tasks inside `finalizeCapturedPayment`. `KitchenProvisioningService` consumes durable `OrderConfirmed`.

## 1. Order statuses

| Status | Meaning | Customer-visible? |
|---|---|---|
| `DRAFT` | Server-side cart. No payment, no token. | Cart |
| `AWAITING_PAYMENT` | Placement accepted. Waiting for UPI or cash. | Pay screen / “go to counter” |
| `CONFIRMED` | Payment accepted, token allocated. Kitchen tasks are provisioned downstream and may still be pending. | Token screen |
| `PREPARING` | At least one required kitchen task started or completed. | Optional |
| `READY` | All required kitchen tasks `COMPLETED` and `required_task_count >= 1`. | Token display |

Phase 0 also listed `ACCEPTED` and `PARTIALLY_READY` as order statuses. **Superseded by Phase 5:** V1 fulfillment is `CONFIRMED` → `PREPARING` → `READY` only.
| `COMPLETED` | Handed over / closed. | Done |
| `CANCELLED` | Terminal unless a **late captured payment** reopens a never-confirmed order. | Cancelled |
| `EXPIRED` | Unpaid timeout. Reopenable by `finalizeCapturedPayment` if never confirmed. | Gone |

Payment-named statuses live on **Payment**, not Order. Refunds live on Payment / `refunds`. Optionally denormalize `orders.refund_status`.

## 2. State diagram

```mermaid
stateDiagram-v2
  [*] --> DRAFT : createDraft
  DRAFT --> AWAITING_PAYMENT : placeOrder
  DRAFT --> EXPIRED : ttl
  DRAFT --> CANCELLED : customerAbandon

  AWAITING_PAYMENT --> CONFIRMED : finalizeCapturedPayment
  AWAITING_PAYMENT --> AWAITING_PAYMENT : paymentFailed_retry
  AWAITING_PAYMENT --> CANCELLED : cancelUnpaid
  AWAITING_PAYMENT --> EXPIRED : unpaidTtl

  EXPIRED --> CONFIRMED : finalizeCapturedPayment_lateCapture
  CANCELLED --> CONFIRMED : finalizeCapturedPayment_lateCapture_ifNeverConfirmed

  CONFIRMED --> ACCEPTED : kitchenAccept
  CONFIRMED --> PREPARING : autoStart
  CONFIRMED --> CANCELLED : managerCancel_afterPaid

  ACCEPTED --> PREPARING : startPrep
  PREPARING --> PARTIALLY_READY : someRequiredFulfilled
  PREPARING --> READY : allRequiredFulfilled
  PARTIALLY_READY --> READY : remainingFulfilled

  READY --> COMPLETED : collected
  ACCEPTED --> CANCELLED : managerCancel
  PREPARING --> CANCELLED : managerCancel
  PARTIALLY_READY --> CANCELLED : managerCancel

  CANCELLED --> [*]
  COMPLETED --> [*]
  EXPIRED --> [*]
```

`EXPIRED`/`CANCELLED` → `CONFIRMED` is **only** allowed from `finalizeCapturedPayment` when `orders.confirmed_at IS NULL` (never previously confirmed). Manager-cancelled **paid** orders must not re-enter kitchen via a duplicate webhook.

## 3. Transitions

| From | To | Actor | Guard | Side effects |
|---|---|---|---|---|
| — | DRAFT | Device / cashier | Location active; channel enabled | `OrderCreated`; mint `ordering_session_id` |
| DRAFT | AWAITING_PAYMENT | `CheckoutService` | Cart non-empty; items available; totals recomputed; method allowed; **no live payment exists yet** | One payment `PENDING`; order number; `orderAccessToken`; outbox `PaymentInitiated`. No token. No kitchen tasks. |
| DRAFT | EXPIRED | `OrderExpiryService` | Draft TTL; `FOR UPDATE`; no live capture | — |
| AWAITING_PAYMENT | CONFIRMED | `PaymentFinalizationService` | Verified capture; amounts match | See finalize transaction in [architecture.md](./architecture.md) |
| EXPIRED / unpaid CANCELLED | CONFIRMED | `PaymentFinalizationService` | Never confirmed; verified capture | Reopen + same confirm side effects; audit `UNEXPIRE_ON_CAPTURE` / `UNCANCEL_ON_CAPTURE` |
| AWAITING_PAYMENT | AWAITING_PAYMENT | System | Payment `FAILED`; new attempt allowed after live row gone | `PaymentFailed` |
| AWAITING_PAYMENT | CANCELLED / EXPIRED | Customer / `OrderExpiryService` | Unpaid; **`FOR UPDATE`**; payment not `SUCCEEDED`; finalize not holding the row | Void/cancel live payment if still pending |
| CONFIRMED+ | kitchen states | Derived from tasks | See [kitchen-architecture.md](./kitchen-architecture.md) | Outbox only (no new tasks) |
| READY | COMPLETED | Cashier / packer | Permission or device collect policy | `OrderCompleted` |
| CONFIRMED…READY | CANCELLED | Manager | `order.cancel`; refund if paid | Cancel **tasks** as `CANCELLED`; do not recook on webhook |
| Any paid | refund | Manager | `order.refund` | Payment refund; order may stay COMPLETED |

## 4. Invalid transitions

Reject (409 / domain error):

- DRAFT → CONFIRMED (skipping payment)
- AWAITING_PAYMENT → kitchen states without finalize
- AWAITING_PAYMENT → CONFIRMED without a verified capture
- CONFIRMED → AWAITING_PAYMENT
- COMPLETED → PREPARING
- CANCELLED (already confirmed once) → CONFIRMED via webhook
- Second token for one order
- Client-sent target order status
- READY with `required_task_count = 0`

Kitchen UIs send **task** commands. Order status is **recomputed**.

## 5. Placement (`CheckoutService.placeOrder`)

1. Authenticate device HMAC or staff; bind location from credential; `canAccessLocation` for staff.
2. Idempotency: `Idempotency-Key` stored in `idempotency_keys` (the HTTP store). Same key + same request hash returns the original result.
3. Re-price and re-check availability in location time. Reject stale prices and sold-out items.
4. Transaction + RLS:
   - upsert draft → `AWAITING_PAYMENT`
   - allocate `order_number`
   - insert **one** live payment (`CREATED`/`PENDING`)
   - insert `order_access_tokens` row
   - outbox
   - audit `ORDER_PLACED`
5. Commit.
6. UPI: `createPayment` after commit; store provider ids; payment stays the **same** row. Retry uses the same `paymentId` / provider idempotency key.
7. CASH: return order number + “pay at counter.” No token.

If `createPayment` fails, payment may become `FAILED`; client may start a **new** attempt only after that terminal state (or retry the same id if still `CREATED`).

## 6. Finalization (`PaymentFinalizationService.finalizeCapturedPayment`)

**The only path** from a verified capture to a cookable order.

In **one** transaction (also used by cashier `confirmCash`):

1. `SET LOCAL app.organization_id`.
2. `SELECT order FOR UPDATE`.
3. `SELECT payments WHERE order_id = … FOR UPDATE`.
4. Identify the payment row being finalized (still locked).
5. Verify caller (webhook already verified; cash: `payment.cash_confirm`).
6. Apply the matrix in [payment-architecture.md](./payment-architecture.md) §9.
7. `Payment.markSucceeded` on the **winning** row (or `SUCCEEDED_DUPLICATE` on extras).
8. If first-time confirm: set order `CONFIRMED`, `confirmed_at`, increment `version`.
9. `Token.allocate` — unique `order_id` makes this idempotent.
10. **Superseded by Phase 4/5:** do **not** create kitchen tasks here. Write durable `OrderConfirmed`. `KitchenProvisioningService` creates tasks later (unique `(order_id, station_id)`). Zero required tasks fails **provisioning only**.
11. `PrintJob.enqueue` with stable keys `receipt:{orderId}`, `kot:{orderId}:{stationId}`.
12. `Outbox.append` (`PaymentConfirmed`, `TokenAllocated`, `OrderConfirmed`, `KitchenTasksCreated` **notify-only**, `PrintRequested` wake-only, optional `NotificationRequested`).
13. `Audit.append` (`PAYMENT_FINALIZED`, plus `UNEXPIRE_ON_CAPTURE` / `UNCANCEL_ON_CAPTURE` / `CASH_CONFIRM` as applicable).
14. Stamp `correlation_id` on order, payment, tasks, print jobs, outbox rows.
15. Commit.

After commit: outbox worker (realtime, notification send, printer **I/O**).

`KitchenTasksCreated` **must not** insert tasks.

## 7. Expiry vs finalize (H8)

`OrderExpiryService` and `PaymentFinalizationService` lock the **same** rows, **always in this order** (prevents deadlock):

```sql
-- DOCUMENTATION EXAMPLE ONLY
SELECT * FROM orders WHERE id = $1 FOR UPDATE;
SELECT * FROM payments WHERE order_id = $1 FOR UPDATE;
```

Never lock `payments` before `orders`. Webhook/recon/cash/expiry all follow this order.

Expiry may mark `EXPIRED` only if:

- order is `DRAFT` or `AWAITING_PAYMENT`, and
- no payment is `SUCCEEDED` or `SUCCEEDED_DUPLICATE` awaiting refund, and
- no payment is in the process of finalize (the lock serializes this).

If finalize holds the lock, expiry waits, then sees `CONFIRMED` and **no-ops**.

If expiry holds the lock first and unsets the order to `EXPIRED`, a later webhook still **reopens** via C1.

## 8. Cancellation and refund

| Situation | Order | Payment | Kitchen | Token |
|---|---|---|---|---|
| Unpaid cancel / expiry | CANCELLED or EXPIRED | CANCELLED / FAILED | None | None |
| Late capture after unpaid expire | Reopen CONFIRMED | SUCCEEDED | Tasks created | Allocated |
| Paid, not preparing, manager cancel | CANCELLED | Refund | Tasks `CANCELLED` | Historical |
| Paid, preparing | Manager + reason | Refund | Tasks `CANCELLED` | Historical |
| Paid, completed, complaint | Stay COMPLETED | Refund | No recook | Historical |
| Duplicate second capture | Unchanged | `SUCCEEDED_DUPLICATE` | No extra tasks | One token |

Refunds never fire from the kiosk.

## 9. Order access (H5)

At place, the server creates `order_access_tokens`:

| Property | Rule |
|---|---|
| Value | Cryptographically random opaque token (not the order UUID) |
| Binding | Exactly one `order_id` |
| TTL | Configurable (default 4 hours, or until `COMPLETED` + 15 minutes) |
| Use | Read that order, poll that payment, receive WS for that order, show token |
| Not use | Other orders, admin, refund, price edit, list location orders |
| Storage on device | Memory / sessionStorage for **this** checkout only |
| Revoke | On TTL, staff revoke, or new checkout on the same kiosk (old token remains valid until TTL so a refresh mid-pay still works; the **UI** only holds the current token) |

`ordering_session_id` (UUID) is stored on the order and on the access token for mobile/kiosk correlation. It is not an authorization secret.

Cashier recovery is `orders.search` with staff permission — not a device “latest order” API.

## 10. Timeouts

| Timer | Default | Effect |
|---|---|---|
| Draft TTL | 30 minutes | EXPIRED if still DRAFT |
| UPI pending | Provider expiry 5–15 minutes | Attempt FAILED; order remains AWAITING_PAYMENT until cash/UPI TTL |
| Cash/UPI unpaid order | 20 minutes | EXPIRED (reopenable by late capture) |
| Ready uncollected | 60 minutes | Stay READY; alert |
| orderAccessToken | 4 hours | Customer poll stops; cashier can still search |

## 11. Actors

| Actor | Stored as |
|---|---|
| Anonymous customer | `CUSTOMER` + device_id + ordering_session_id |
| Staff | `STAFF` + user_id |
| Kitchen device | `DEVICE` + device_id |
| Payment provider | `PROVIDER` + provider_account_id |
| Expiry / reconciliation | `SYSTEM` |
