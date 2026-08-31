# Token Design

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [ADR 0007](./adr/0007-token-sequence-locking.md), [database-design.md](./database-design.md)

## 1. Three identifiers

| Id | Example | Role |
|---|---|---|
| Internal order id | `018f…` UUID | Primary key, APIs, FKs |
| Order number | `ORD-20260830-00152` | Staff search, receipts, support |
| Customer token | `57` | Shouted, shown on TV, printed large |

The token is **not** the primary key. It is reused after reset. It is meaningless across locations or days.

## 2. Reset policy

Location setting `token_reset_policy`:

| Policy | `period_key` | Typical use |
|---|---|---|
| `DAILY` (default) | Location-local `YYYY-MM-DD` | Tiffin / QSR |
| `NEVER` | `FOREVER` | Low volume, avoid reuse confusion |
| `SHIFT` (later) | `{date}:{shiftId}` | Multi-shift kitchens |

V1 implements `DAILY` and `NEVER`. Sequence date is always computed in `locations.timezone`, not UTC. A 12:30 AM IST order on 31 Aug is period `2026-08-31`, even if UTC is still 30 Aug.

Order numbers use a **separate** sequence (`order_number_sequences`) so draft/failed payments do not consume customer tokens.

## 3. Allocation moment

Token is allocated **only** inside `PaymentFinalizationService.finalizeCapturedPayment`.

Not allocated:

- on draft
- on placeOrder
- on showing UPI QR
- on frontend "success"
- on print
- on kitchen accept

One order → at most one token (`tokens.order_id` unique).

## 4. Concurrency design

Many tablets, phones, and cashiers can confirm payments in the same second (webhooks + cash).

### Mechanism

1. Compute `period_key` from location timezone.
2. In the confirmation transaction:

```sql
-- DOCUMENTATION EXAMPLE ONLY — NOT A PHASE 0 MIGRATION
INSERT INTO token_sequences (location_id, organization_id, period_key, last_value, updated_at)
VALUES ($location, $org, $period, 1, now())
ON CONFLICT (location_id, period_key)
DO UPDATE SET
  last_value = token_sequences.last_value + 1,
  updated_at = now()
RETURNING last_value;
```

3. Insert `tokens` with that `token_number`.
4. Unique index `(location_id, period_key, token_number)` is the second lock.

`ON CONFLICT DO UPDATE` in PostgreSQL locks the sequence row. Concurrent transactions serialize on that row and receive distinct integers. No application-level random, no `MAX(token_number)+1` without a lock, no Redis-only counter (Redis can be added later as a cache, not the source of truth).

### Why not `MAX()+1`

Two transactions can both read MAX=56 and both insert 57. Unique index would fail one; that is a retry loop under load. The sequence row is simpler and cheaper.

### Why not UUID tokens

Customers and cooks cannot shout UUIDs. TVs cannot display them usefully.

### Why not one global sequence

Locations would steal each other's numbers and reset policies would collide.

## 5. How duplicates are prevented

| Layer | Protection |
|---|---|
| Sequence row lock | Distinct incrementing values |
| `UNIQUE (location_id, period_key, token_number)` | DB rejects a double insert |
| `UNIQUE (order_id)` on tokens | Same order cannot get two tokens |
| Confirmation idempotency | Second webhook does not allocate again |
| Place-order idempotency | Double tap does not create two payable orders |

If the unique insert fails (should only happen on bugs), the confirmation transaction rolls back and the worker retries. The order is not left CONFIRMED without a token.

## 6. Display and reuse

- Token display shows `token_number` for READY (and optionally PREPARING).
- After COMPLETED, the number may remain on a "recently completed" strip for a short time, then drop.
- Next day, `57` may be issued again. The TV must not keep yesterday's 57 as ready.
- Queries for the board always filter `period_key = today(location)`.

## 7. Gaps

Gaps are allowed (rolled-back confirmation after increment is theoretically possible if someone increments outside the same transaction — **do not**). If we increment and insert in one transaction, a rollback releases both. Gaps then only appear if we later delete tokens (we do not) or skip numbers by policy.

Do not reuse a skipped number mid-day; it confuses the kitchen.

## 8. Multi-station orders

One token for the whole order, even if IDLI + DOSA + COFFEE go to three stations. Stations see the same token on every task.

## 9. Cash vs UPI

Both allocate at confirmation. Cash customers waiting at the cashier get the token from the cashier screen / printed slip at the moment money is taken, not at kiosk place.

## 10. Recovery

If the customer paid and the kiosk died:

- Server already has the token after `finalizeCapturedPayment`.
- The kiosk recovers with the **`orderAccessToken`** stored for this checkout (sessionStorage), not “latest order on this device.”
- The next customer on the same tablet starts a new session and cannot read the previous ticket via a device-global API.
- If the access token is lost, the **cashier** searches by order number (privileged).
- There is no “guess next token” on the client.

Late capture after expiry still allocates exactly one token (unique `order_id`) when finalize reopens the order.
