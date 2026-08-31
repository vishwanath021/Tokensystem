# ADR 0006: Money as integer paise

Status: Accepted  
Date: 2026-08-30

## Context

IEEE floats cannot represent 0.10 reliably. Indian UPI amounts are paise-accurate.

## Decision

Store and compute all money as `BIGINT` paise. Currency is INR. Tax rates stored as basis points. JSON APIs may serialize BigInt as string.

## Consequences

- No `number` prices in domain code.
- Display layer formats paise → `₹`.

## Alternatives rejected

- `NUMERIC(12,2)` only: acceptable in SQL but JS still needs an integer discipline; paise is one rule everywhere.
- Floating `DOUBLE`: rejected.
