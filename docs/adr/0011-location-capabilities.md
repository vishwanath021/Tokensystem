# ADR 0011: Location capabilities

Status: Accepted  
Date: 2026-08-30

## Context

Shops differ: cash-only, no printer, no dine-in, no stations. Scattered `if (env)` and hardcoded UI flags will rot.

## Decision

Store a versioned capabilities object on `location_settings`. Resolve via one `LocationCapabilities` API. Frontends receive the resolved object and hide illegal actions; the server still enforces. UPI merchant selection is `provider_account_id`, not a loose `upiProvider` flag.

Keys include: cash, UPI, receipt/kitchen print, digital receipt, customer phone, token display, voice, dine-in, takeaway, mobile ordering, station routing.

## Consequences

- New feature = new key + Zod default false + server guard.
- Not a third-party feature-flag SaaS in V1.

## Alternatives rejected

- Per-app hardcoded constants.
- LaunchDarkly for restaurant hardware facts.
