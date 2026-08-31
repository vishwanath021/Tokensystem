# Multi-Tenancy

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [ADR 0002](./adr/0002-organization-restaurant-location.md), [ADR 0017](./adr/0017-postgres-rls.md), [security.md](./security.md)

## 1. Hierarchy

```text
Organization     ABC Foods Pvt Ltd     billing + isolation root + RLS key
  Restaurant     Sri Sai Tiffins       brand
    Location     Madhapur              operations
    Location     Kukatpally
  Restaurant     ABC Biryani
    Location     Gachibowli
```

| Level | Owns |
|---|---|
| Organization | Users, roles, billing (later), **provider_accounts** defaults, QR keys |
| Restaurant | Brand identity; optional future master menu |
| Location | Menu instance, prices, tokens, orders, devices, kitchen, printers, capabilities, timezone, optional provider account override |

Smallest customer: one org, one restaurant, one location.

## 2. Isolation root

**`organization_id` is the hard tenant boundary.** Enforced by:

1. `TenantContext` from credentials (never from an untrusted body field).
2. Explicit `WHERE organization_id = ctx.organizationId` on every query.
3. **PostgreSQL RLS** (`SET LOCAL app.organization_id`) on tenant-owned tables.

A query that returns another organization's row is a Sev-1 bug.

`location_id` is the **operational** boundary inside a tenant. Application `canAccessLocation` + `WHERE location_id` for kiosk/KDS/cashier-at-one-store. **No location-level RLS** in V1: org-scoped owners need multi-location reports; restaurant-scoped managers are filtered in the application.

Madhapur kiosk must not read Kukatpally orders. A Sri Sai restaurant manager must not read ABC Biryani orders.

## 3. Never trust the body

| Caller | Source of tenant context |
|---|---|
| Kiosk / KDS / TV / printer agent | Device row → org + location |
| Cashier / admin | Session user + **authorized** active location (`canAccessLocation`) |
| Customer mobile | Short-lived location capability from QR exchange |
| Customer order poll | `orderAccessToken` → one order → its org/location |
| Payment webhook | `provider_accounts.public_id` → account → org; payment.org must match |
| Reconciliation worker | Loads payment, `SET LOCAL` to that org |
| Platform operator | Break-glass, audited, still one org per `SET LOCAL` |

Algorithm:

1. Authenticate.
2. Build `TenantContext { organizationId, locationId?, userId?, deviceId?, permissions }`.
3. `SET LOCAL app.organization_id`.
4. Repositories add `WHERE organization_id` (and location when operational).
5. Staff: `canAccessLocation` before using a location.
6. Wrong id → 404.

Prisma `scopedClient(ctx)` is mandatory. Raw client without tenant where-clause is a review reject **even with RLS**.

## 4. Cross-location staff

OWNER (org scope) may switch locations via a server call. Restaurant scope sees only that brand’s locations. Location scope sees one outlet.

## 5. Provider accounts and webhooks

See [payment-architecture.md](./payment-architecture.md) §4.

Webhook URLs carry `public_id`, not `organization_id`. After signature verify, require `payment.organization_id = account.organization_id`. Lookup payments and inbox rows by **`provider_account_id` plus** the PSP identifier. Two accounts may share the same `pay_123` / event `123`; they are different rows.

Location `provider_account_id` overrides org default. The override row must belong to the same organization.

## 6. Shared catalog later

Copies become location-owned rows. Never share UUIDs across organizations.

## 7. Reporting

Filter by `canAccessLocation` set. SQL views still include `organization_id` and run under RLS.

## 8. Testing

- API: org B cannot read org A by id.
- API: restaurant manager cannot read sibling restaurant.
- **DB:** session `SET LOCAL app.organization_id = A` cannot select org B rows (RLS).
- Webhook for account of org A cannot finalize org B payment.

See [testing-strategy.md](./testing-strategy.md).
