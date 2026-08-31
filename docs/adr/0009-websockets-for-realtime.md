# ADR 0009: WebSockets as hints

Status: Accepted  
Date: 2026-08-30

## Context

Kitchen, cashier, kiosk, and token TVs need fast updates. Networks drop. Processes restart.

## Decision

Use WebSockets from the API process. Authenticate on upgrade. Topics are location-scoped from credentials. After reconnect, clients **refetch snapshots**. The database is the system of record.

## Consequences

- No event-sourcing requirement.
- Single instance first; Redis pub/sub when we add a second API replica.
- Voice announcement is a client of `OrderReady`.

## Alternatives rejected

- SSE-only: weaker two-way for kitchen.
- Firebase/Pusher as source of truth: second database of orders.
- Polling only: acceptable fallback, too slow as the only path for KDS.
