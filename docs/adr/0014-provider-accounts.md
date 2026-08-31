# ADR 0014: Provider accounts

Status: Accepted  
Date: 2026-08-30

## Context

Webhooks and merchant secrets were described as “env per merchant” without a table. That does not scale to many organizations.

## Decision

`provider_accounts` is a first-class tenant-owned row: provider, `external_merchant_id`, `secret_ref`, opaque `public_id` for webhook URLs, optional `location_id`. Locations reference `provider_account_id` instead of a loose `upiProvider` string. Raw secrets are never stored in ordinary columns.

After verify, `payment.organization_id` must equal `account.organization_id`.

PSP identifiers are **account-scoped**. Uniques:

- `payments (provider_account_id, provider_payment_id)` where payment id is present
- `inbox_events (provider_account_id, provider_event_id)`
- `refunds (provider_account_id, provider_refund_id)` where refund id is present

Do not unique on `(provider, provider_payment_id)` or `(provider, provider_event_id)` alone.
