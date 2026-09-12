# ADR 0013: Checkout and payment finalization orchestrators

Status: Accepted  
Date: 2026-08-30  
Supersedes: implied Payment↔Ordering call cycle in the first Phase 0 draft

## Context

Payment cannot commit `SUCCEEDED` without a token; Ordering cannot assert success that is not yet written. Domain modules importing each other created a split-brain and a cycle.

## Decision

Add application services, not aggregates:

- `CheckoutService` — place order, one live payment, `orderAccessToken`
- `PaymentFinalizationService.finalizeCapturedPayment` — the only paid-order writer

Modules expose commands; they do not import each other for this flow.

## Consequences

Webhook, reconciliation, and cash confirm all enter the same finalize function.

**Superseded by Phase 4/5 implementation decision / [ADR 0018](./0018-kitchen-provisioning-downstream.md):** kitchen tasks are **not** created inside `finalizeCapturedPayment`. Finalize writes durable `OrderConfirmed`; `KitchenProvisioningService` provisions independently.
