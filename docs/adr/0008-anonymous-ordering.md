# ADR 0008: Anonymous ordering default

Status: Accepted  
Date: 2026-08-30

## Context

Tiffin customers will not register. Forcing phone/email kills conversion and creates unnecessary PII.

## Decision

No customer account is required. Order id, order number, and token identify the transaction. Phone/name are optional and only enable notifications or lookup.

## Consequences

- Recovery uses device latest-order or cashier search, not "log in".
- `customers` table is sparse.
- KYC/loyalty deferred.

## Alternatives rejected

- Mandatory OTP before cart: hostile to walk-up tablets.
