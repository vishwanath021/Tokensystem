# Kitchen Architecture

Status: Phase 5 implementation is authoritative.  
Phase 0 design below is **superseded by Phase 4/5 implementation decision** / [ADR 0018](./adr/0018-kitchen-provisioning-downstream.md) wherever it says finalize creates kitchen tasks or uses `NEW`/`ACCEPTED`/`PREPARING`/`READY` as **task** statuses.

## Current source of truth (Phase 5)

1. `PaymentFinalizationService` remains the only paid-order finalizer.
2. It does **not** create kitchen tasks.
3. It writes `OrderConfirmed` transactionally with SUCCEEDED payment + token.
4. `KitchenProvisioningService.provisionOrder` consumes that durable event downstream.
5. Provisioning failure cannot roll back payment/token.
6. Provisioning is idempotent and independently recoverable.
7. Kitchen **task** states: `QUEUED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`.
8. Order fulfillment states: `CONFIRMED` → `PREPARING` → `READY`.
9. `READY` requires at least one required task and all required tasks `COMPLETED`.
10. This supersedes “create kitchen work inside finalization.”

Do not implement a second kitchen writer inside finalize. Printing / SMS / WhatsApp are Phase 6 and are not implemented.

## 1. Purpose

Turn a **confirmed paid** order into station-level work, show it on cheap tablets/TVs (KDS), and roll station progress back up to one customer order and one token.

## 2. Principles

- Kitchen never sees unpaid orders.
- One order, one token, many tasks.
- **One writer for task rows:** `KitchenProvisioningService.provisionOrder`, downstream of durable `OrderConfirmed`.
- Outbox `OrderConfirmed` is the durable trigger. The handler inserts tasks; the outbox row itself is not an insert. Do not create tasks from KDS.
- Cooks mutate **tasks**, not payment/token.
- Order fulfillment is aggregated from required tasks.
- Station routing is configuration (variant `catalogKey` replaces item-level when present). Missing routing → default **MAIN**.
- Printer I/O is Phase 6 and does not exist in V1.

## 3. Stations

Examples: `IDLI`, `DOSA`, `FRY`, `BEVERAGE`, `PACKING`, and the required fallback **`MAIN`**.

Every active location has a `MAIN` station with `is_required_for_ready = true` (created at location provision). `kitchenStationRoutingEnabled` false → all items route to `MAIN`.

| Field | Use |
|---|---|
| code / name | Display |
| sort_order | KDS columns |
| is_required_for_ready | If false, informational only (does not block READY) |
| is_active | Soft off |

## 4. Routing and task creation (exactly one place)

**Superseded by Phase 4/5:** creation happens in `provisionOrder`, not inside finalize.

`kitchen_routing_rules` maps catalogKey → stations. Variant key replaces item-level when present. At provision:

```text
KitchenProvisioningService.provisionOrder(order):
  for each order line, collect stations from routes
  if none: use MAIN
  insert kitchen_tasks for each distinct station (ON CONFLICT DO NOTHING)
  required = tasks whose station.is_required_for_ready
  if count(required) < 1: FAIL provisioning only (payment/token unchanged)
```

**Idempotency:** unique `(order_id, station_id)` plus `kitchen_provisionings.order_id`. Re-running provision after a retry does not duplicate tasks.

Example: 2 Idli → IDLI, 1 Dosa → DOSA, 2 Coffee → BEVERAGE → three tasks, one token.

PACKING (V1): created at confirm for TAKEAWAY if a PACKING station exists. PACKING may only move to READY when all other **required food** stations for that order are fulfilled (application guard). DINE_IN without PACKING: READY when all required food stations are fulfilled.

## 5. Task state machine

**Current (Phase 5):**

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> IN_PROGRESS : start
  IN_PROGRESS --> COMPLETED : complete
  QUEUED --> CANCELLED : orderCancelledAfterConfirm
  IN_PROGRESS --> CANCELLED : orderCancelledAfterConfirm
```

| Status | Meaning |
|---|---|
| `QUEUED` | Visible on the assigned station |
| `IN_PROGRESS` | Cook started the station ticket |
| `COMPLETED` | Station finished. Counts toward order READY when `required` |
| `CANCELLED` | Closed because the order was cancelled after confirm. **Not** fulfilled |

`READY` is an **order** fulfillment status, not a task status.

Historical Phase 0 vocabulary (`NEW` / `ACCEPTED` / `PREPARING` / `READY` as task statuses) is **superseded** and must not be implemented.

`CANCELLED` must never be stored as `COMPLETED`.

Task updates: `UPDATE … WHERE id = $id AND version = $v` (or `status = expected`). `version` increments.

## 6. Aggregation / READY rules (no vacuous READY)

Let `R` = tasks for the order whose station has `is_required_for_ready = true`.

**Invariant after successful provision:** `count(R) >= 1`. Provision fails otherwise; payment stays `SUCCEEDED`.

| Condition | Order status |
|---|---|
| Paid + token; kitchen not yet started | `CONFIRMED` |
| First required start or complete | `PREPARING` |
| All of R `COMPLETED` and `count(R) >= 1` | `READY` |

`ACCEPTED` and `PARTIALLY_READY` as order statuses are Phase 0 vocabulary and are **not** current V1 states.

**Fulfilled** means task status `COMPLETED` and `required = true`.

**Not fulfilled:** `QUEUED`, `IN_PROGRESS`, `CANCELLED`.

Non-required stations do not block READY.

If a **required** task is cancelled while others are still cooking, the parent order is `CANCELLED` (paid cancel path), not `PARTIALLY_READY`. Do not announce the token as ready.

Empty `R` after provision is a **bug**; treat as failed provisioning, not READY, and never fail the payment.

Partial-ready is station-level, not “1 of 2 dosas.” V1 does not split quantity.

## 7. KDS UI (design only)

- Filter by `device.config.stationIds`.
- Show token large, items, fulfillment type, elapsed time.
- Actions: Accept, Ready, Bump.
- Reconnect: refetch open tasks; websocket is a hint.
- Multiple screens per station: CAS on `version` / expected status.

## 8. Events

| Event | When | May insert tasks? |
|---|---|---|
| `KitchenTasksCreated` | After successful `provisionOrder` | **No** — notify only |
| `OrderAccepted` / `OrderPreparing` / `OrderPartiallyReady` / `OrderReady` | Derived | No |
| `PrintRequested` (KOT) | Finalize enqueue | No |

Default KOT: one job per station (`kot:{orderId}:{stationId}`).

## 9. Printing

Printing is not in Kitchen. Finalize enqueues jobs. Reprint is a new job, audited.

## 10. Forbidden

- Confirm payments, allocate tokens, change prices
- Client-sent “order is READY”
- Creating tasks from KDS or from `PaymentFinalizationService`
- Reading other locations’ tasks
- Treating `CANCELLED` as fulfilled
