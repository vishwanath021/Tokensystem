# ADR 0012: Print queue decoupled from orders

Status: Accepted  
Date: 2026-08-30

## Context

Thermal printers fail constantly. Payment confirmation must not.

## Decision

`print_jobs` is a durable queue owned by the Printing module. Order confirmation may insert jobs in the same transaction for durability, but job failure/retry happens after commit. `OrderService` does not call printer SDKs. Reprints are new jobs and are audited.

## Consequences

- Local printer agent is the primary adapter.
- Offline printers leave orders CONFIRMED.

## Alternatives rejected

- Synchronous print in the confirm request/response.
- Cloud-only print API as the only path.
