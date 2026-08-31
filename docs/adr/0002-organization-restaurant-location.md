# ADR 0002: Organization → Restaurant → Location

Status: Accepted  
Date: 2026-08-30

## Context

ABC Foods may own Sri Sai Tiffins and ABC Biryani, each with several outlets. Tokens, printers, and menus are per outlet. Billing is per company.

## Decision

Three-level hierarchy:

1. **Organization** — tenant isolation and billing root
2. **Restaurant** — brand
3. **Location** — operational system of record (orders, tokens, devices, kitchen)

Even single-shop tenants get all three rows.

## Consequences

- Every operational table has `organization_id` and `location_id`.
- Users can be scoped at any of the three levels.
- Brand-level shared menus can be added later as templates without moving orders.

## Alternatives rejected

- Location-only: cannot group brands or bill a company cleanly.
- Org + location only: loses brand; cheap to keep restaurant.
