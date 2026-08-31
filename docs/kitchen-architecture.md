# Kitchen Architecture

Status: Phase 0 design — **remediated 2026-08-30**

## 1. Purpose

Turn a **confirmed** order into station-level work, show it on cheap tablets/TVs (KDS), optionally print KOTs, and roll station progress back up to one customer order and one token.

## 2. Principles

- Kitchen never sees unpaid orders.
- One order, one token, many tasks.
- **One writer for task rows:** `Kitchen.createRequiredTasks`, called only from `PaymentFinalizationService`.
- Outbox events (`KitchenTasksCreated`, `OrderConfirmed`) notify KDS / print wake / realtime / analytics. They **must not** insert tasks.
- Cooks mutate **tasks**, not order status enums.
- Order status is derived from tasks (plus explicit complete/cancel).
- Station routing is configuration. Missing routing → default **MAIN**, never zero required tasks.
- Printer I/O does not block cooking.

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

`item_station_routes` maps items → stations. At finalize:

```text
Kitchen.createRequiredTasks(order):
  for each order line, collect stations from routes
  if none: use MAIN
  insert kitchen_tasks for each distinct station (ON CONFLICT DO NOTHING)
  required = tasks whose station.is_required_for_ready
  if count(required) < 1: FAIL the finalize transaction
```

Example: 2 Idli → IDLI, 1 Dosa → DOSA, 2 Coffee → BEVERAGE → three tasks, one token.

PACKING (V1): created at confirm for TAKEAWAY if a PACKING station exists. PACKING may only move to READY when all other **required food** stations for that order are fulfilled (application guard). DINE_IN without PACKING: READY when all required food stations are fulfilled.

**Idempotency:** unique `(order_id, kitchen_station_id)`. Re-running finalize after a retry does not duplicate tickets.

## 5. Task state machine

```mermaid
stateDiagram-v2
  [*] --> NEW
  NEW --> ACCEPTED : cookAccept
  NEW --> PREPARING : autoStart
  ACCEPTED --> PREPARING : start
  PREPARING --> READY : stationDone
  READY --> COMPLETED : bump / order collected
  NEW --> CANCELLED : orderCancelledAfterConfirm
  ACCEPTED --> CANCELLED : orderCancelledAfterConfirm
  PREPARING --> CANCELLED : orderCancelledAfterConfirm
```

| Status | Meaning |
|---|---|
| `NEW` | Ticket visible |
| `ACCEPTED` | Cook claimed |
| `PREPARING` | In progress |
| `READY` | Station finished its items |
| `COMPLETED` | Bumped / order collected. **`close_reason = FULFILLED` only** |
| `CANCELLED` | Closed because the **order** was cancelled after confirm. **Not** fulfilled. |

`CANCELLED` must never be stored as `COMPLETED`.

Task updates: `UPDATE … WHERE id = $id AND version = $v` (or `status = expected`). `version` increments.

## 6. Aggregation / READY rules (no vacuous READY)

Let `R` = tasks for the order whose station has `is_required_for_ready = true`.

**Invariant after confirm:** `count(R) >= 1`. Confirm fails otherwise.

| Condition | Order status |
|---|---|
| Just confirmed | `CONFIRMED` |
| Any of R in ACCEPTED/PREPARING; none of R fulfilled | `ACCEPTED` or `PREPARING` |
| Some but not all of R **fulfilled** | `PARTIALLY_READY` |
| All of R **fulfilled** and `count(R) >= 1` | `READY` |
| Order collected | `COMPLETED` (fulfilled tasks → COMPLETED) |
| Any **required** task `CANCELLED` (manager cancel) | Order `CANCELLED`; remaining required tasks `CANCELLED`; **not** READY |

**Fulfilled** means status `READY` or (`COMPLETED` and `close_reason = FULFILLED`).

**Not fulfilled:** `NEW`, `ACCEPTED`, `PREPARING`, `CANCELLED`.

Non-required stations do not block READY.

If a **required** task is cancelled while others are still cooking, the parent order is `CANCELLED` (paid cancel path), not `PARTIALLY_READY`. Do not announce the token as ready.

Empty `R` after confirm is a **bug**; treat as failed finalize, not READY.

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
| `KitchenTasksCreated` | Finalize, after inserts | **No** — notify only |
| `OrderAccepted` / `OrderPreparing` / `OrderPartiallyReady` / `OrderReady` | Derived | No |
| `PrintRequested` (KOT) | Finalize enqueue | No |

Default KOT: one job per station (`kot:{orderId}:{stationId}`).

## 9. Printing

Printing is not in Kitchen. Finalize enqueues jobs. Reprint is a new job, audited.

## 10. Forbidden

- Confirm payments, allocate tokens, change prices
- Client-sent “order is READY”
- Creating tasks from outbox/KDS
- Reading other locations’ tasks
- Treating `CANCELLED` as fulfilled
