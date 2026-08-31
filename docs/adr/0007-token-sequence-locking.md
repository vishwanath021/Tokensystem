# ADR 0007: Token sequence locking

Status: Accepted  
Date: 2026-08-30

## Context

Multiple devices confirm payments at once. Tokens must be short, unique per location-day, and never duplicated.

## Decision

Maintain `token_sequences` keyed by `(location_id, period_key)`. Increment with `INSERT … ON CONFLICT DO UPDATE … RETURNING`. Enforce `UNIQUE (location_id, period_key, token_number)` and `UNIQUE (order_id)`. Allocate only inside the confirmation transaction.

## Consequences

- Concurrent confirms serialize on one row per location-day — acceptable at 50 customers.
- No Redis required for correctness.

## Alternatives rejected

- `MAX(token)+1` without locking.
- Client-generated tokens.
- UUID as customer token.
