# ADR 0018: Kitchen provisioning is downstream of payment finalization

Status: Accepted  
Date: 2026-09-12  
Supersedes: the Phase 0 rule that `PaymentFinalizationService` / `Kitchen.createRequiredTasks` is the only kitchen-task writer (see [ADR 0013](./0013-checkout-finalization-orchestrator.md) consequences, [kitchen-architecture.md](../kitchen-architecture.md) Phase 0 text)

## Context

Phase 0 designed paid-order consistency as one transaction that marked payment `SUCCEEDED`, confirmed the order, allocated a token, and inserted kitchen tasks. Phase 4 implemented `PaymentFinalizationService.finalizeCapturedPayment` as the only paid-order writer and intentionally **did not** insert kitchen tasks. Phase 5 accepted that kitchen work is provisioned from the durable `OrderConfirmed` outbox event.

A kitchen configuration failure must never roll back a captured payment or allocated token.

## Decision

1. `PaymentFinalizationService` remains the only paid-order finalizer.
2. It does **not** create kitchen tasks.
3. It writes `OrderConfirmed` in the same finalize transaction (with payment success and token allocation).
4. `KitchenProvisioningService.provisionOrder` consumes that durable event downstream (outbox worker and recovery sweep).
5. Provisioning failure cannot roll back payment or token.
6. Provisioning is idempotent (`kitchen_provisionings.order_id` unique; tasks unique `(order_id, station_id)`) and independently recoverable.
7. Current kitchen **task** states are `QUEUED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`.
8. Current order **fulfillment** states after pay are `CONFIRMED` → `PREPARING` → `READY`.
9. `READY` requires at least one required task and all required tasks `COMPLETED`.
10. This supersedes the earlier “create kitchen work inside finalization” text.

V1 realtime: the in-process WS hub lives in the API process. Worker provisioning may not push immediately. Durable state + KDS GET/poll/reconnect is accepted. Do not move kitchen inserts back into finalize merely to get a push. Do not add Kafka, Redis, or NATS for this.

## Consequences

- Recovery must make forward progress when some historical orders have configuration errors (pagination + retry/backoff records; never a fake successful provisioning marker).
- Device browser WebSockets use short-lived tickets issued over HMAC HTTP, not HMAC signatures in the WS URL.
