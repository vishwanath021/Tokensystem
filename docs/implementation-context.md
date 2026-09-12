# Implementation context

Read this first. Then open **only** the detailed doc for the topic you are changing. Do not reread the full architecture pack every task.

**Source-of-truth order:** `docs/*` → `docs/adr/*` → `PHASE-0.1-FINAL-VALIDATION.md` → `PHASE-0-REMEDIATION-REPORT.md` → historical reviews (history only). Do not implement superseded defects from `PHASE-0-SELF-REVIEW.md`.

**If you must change approved architecture:** stop and document a proposed deviation. Do not invent it in code.

---

## 1. Product

TokenSystem is a multi-tenant SaaS platform for Indian tiffin / QSR outlets: anonymous kiosk and mobile ordering, UPI or cash, short daily tokens, kitchen stations, cheap-device printing, and a token TV. The kiosk is one channel, not the product. See [product-requirements.md](./product-requirements.md).

## 2. Architecture style

Modular monolith: one Fastify process, one PostgreSQL database, thin React apps. Application services orchestrate; domain modules do not import each other recursively. Ports for payment, print, and notification adapters. No microservices, Kafka, or Kubernetes. See [architecture.md](./architecture.md), [ADR 0001](./adr/0001-modular-monolith.md).

## 3. Stack (intended, not all installed)

pnpm monorepo · Node.js / TypeScript / Fastify · React / Vite frontends · PostgreSQL 16+ · Prisma **in `apps/api`** · Zod · WebSockets · Vitest + Playwright · Docker Compose. Money is `BIGINT` paise. See [ADR 0003](./adr/0003-prisma-postgresql.md), [ADR 0006](./adr/0006-money-as-integer-paise.md), [ADR 0010](./adr/0010-monorepo-layout.md).

## 4. Tenant hierarchy

Organization (SaaS isolation + RLS) → Restaurant (brand) → Location (operations: menu, tokens, devices, kitchen). Staff login is `organizationSlug + email + password`. Location access: `canAccessLocation` (org / restaurant / location scope; no sibling brand). See [multi-tenancy.md](./multi-tenancy.md), [ADR 0002](./adr/0002-organization-restaurant-location.md), [ADR 0016](./adr/0016-staff-login-org-slug.md), [ADR 0017](./adr/0017-postgres-rls.md).

## 5. Module boundaries

| Layer | Owns | Does not |
|---|---|---|
| `CheckoutService` / `PaymentFinalizationService` | Place + **only** paid-order writer `finalizeCapturedPayment` (SUCCEEDED + CONFIRMED + token + durable `OrderConfirmed`) | Domain aggregates; **does not** create kitchen tasks |
| Ordering | Order aggregate, legal transitions | Tokens, payment success, kitchen inserts |
| Payment | Payment/refund + `PaymentProvider` port | Confirm orders |
| Token | Sequences + allocate (finalize only) | — |
| Kitchen | Stations, routing, `KitchenProvisioningService` (downstream of `OrderConfirmed`), task commands, READY aggregation | Payments; must not be a second paid-order writer |
| Printing / Notifications | Downstream of `OrderConfirmed` / `KitchenTasksProvisioned` / `OrderReady`. Print jobs + mock SMS/WhatsApp. Never inside finalize | Device I/O or notify I/O inside finalize / provision / READY |
| Tenant | Org/restaurant/location, capabilities, `provider_accounts` | — |
| Device / IAM | HMAC devices, RBAC, sessions, short-lived device WS tickets | Customer accounts |
| Outbox worker | `SKIP LOCKED`; kitchen handler calls `provisionOrder` **before** marking `OrderConfirmed` processed | Creating a second kitchen writer inside finalize |

Customer Display is a read model + WS topic, not a module. See [architecture.md](./architecture.md), [ADR 0013](./adr/0013-checkout-finalization-orchestrator.md).

## 6. Phase 1 exact scope

Foundation only ([implementation-roadmap.md](./implementation-roadmap.md)):

- pnpm workspace: `apps/api`, `packages/shared`, Compose
- Prisma in `apps/api`: tenant, identity, devices, `location_settings`, `provider_accounts`, **RLS**
- Fastify: health, structured logs (`requestId`, `correlationId`), Zod, `TenantContext` + `SET LOCAL app.organization_id`
- Staff auth + `canAccessLocation` (system roles in code)
- Device pairing (single-use, TTL) + **HMAC** with **encrypted** signing key at rest
- Capabilities resolver + `provider_account_id`
- Audit writer
- Outbox table + claim worker (handlers may be no-op)
- Vitest + real Postgres: isolation + RLS + HMAC (valid / invalid / rotate / revoke / replay)

**Exit:** `compose up`, migrate, create org/location, pair a device, signed ping works, replay rejected, org B cannot `SELECT` org A rows under RLS.

## 7. Phase 1 exclusions

No kiosk/admin/kitchen/cashier UI. No Razorpay/Cashfree. No full order/payment/token/kitchen/print product flows. No `packages/database`. No Kafka/K8s. Do not implement `finalizeCapturedPayment` beyond schema/auth hooks needed for later.

## 8. Security invariants

- Tenant from credentials, never from an untrusted body `organizationId` / `locationId`.
- Device: `HMAC-SHA256(deviceSigningKey, canonical)`. Store `credential_key_ciphertext` + version — **not** Argon2 `credential_hash`. Never log the plaintext key. See [security.md](./security.md), [ADR 0015](./adr/0015-device-and-qr-auth.md), [PHASE-0.1-FINAL-VALIDATION.md](../PHASE-0.1-FINAL-VALIDATION.md).
- Staff passwords: Argon2 on `users.password_hash` only.
- Kiosk cannot refund or edit menu. No `GET /devices/me/latest-order`.
- Printed location QR is a **signed** payload (`locationId`, `kid`, signature), exchanged for a short-lived capability.
- Webhooks (later): `/webhooks/payments/{public_id}`; `payment.organization_id` must match `provider_account`.
- Sensitive writes append `audit_logs` in the same transaction.

## 9. Database invariants (Phase 1 relevant)

Full list: [database-design.md](./database-design.md) §5.

- RLS on tenant-owned tables; `SET LOCAL app.organization_id`. Location isolation is application-level. See [ADR 0017](./adr/0017-postgres-rls.md).
- `provider_accounts`: `secret_ref` (not raw secrets); unique `public_id`; unique `(provider, external_merchant_id)`. See [ADR 0014](./adr/0014-provider-accounts.md).
- PSP ids (when payments land): unique `(provider_account_id, provider_payment_id)` and `(provider_account_id, provider_event_id)` — **not** provider-global.
- Devices: encrypted HMAC key columns, not `credential_hash`.
- Outbox: `FOR UPDATE SKIP LOCKED` + `claim_until`. See [ADR 0004](./adr/0004-transactional-outbox.md).
- HTTP idempotency: `idempotency_keys` only (when you add place/confirm).
- Capabilities live on `location_settings` JSONB + Zod. See [ADR 0011](./adr/0011-location-capabilities.md).

Later (not Phase 1 code): one `SUCCEEDED` payment per order; one live `CREATED`/`PENDING`; one token per order; kitchen task unique `(order_id, station_id)`.

## 10. File / module conventions

```text
apps/api          Fastify monolith (Prisma schema here)
packages/shared   Zod/types/constants only
apps/admin        Phase 2 minimal menu management UI
apps/kiosk|kitchen|cashier|token-display   later
docs/ adr/        architecture — do not “fix” product rules in code first
infra/            Compose
```

Domain folders inside `apps/api`. Payment/print/notify adapters stay in the API until a second process needs them. Frontends do not own price, tax, token, or payment success.

## 11. Where to read next

| Topic | Open |
|---|---|
| Modules, orchestrators, deps | [architecture.md](./architecture.md), [ADR 0013](./adr/0013-checkout-finalization-orchestrator.md) |
| Tables, RLS, uniques, money | [database-design.md](./database-design.md) |
| AuthN/Z, HMAC, QR, login | [security.md](./security.md), ADR 0015, 0016 |
| RLS + `canAccessLocation` | [multi-tenancy.md](./multi-tenancy.md), ADR 0017 |
| Tests / races | [testing-strategy.md](./testing-strategy.md) |
| Compose / workers | [deployment-architecture.md](./deployment-architecture.md) |
| Phase sequence | [implementation-roadmap.md](./implementation-roadmap.md) |
| HMAC + account-scoped PSP ids | [PHASE-0.1-FINAL-VALIDATION.md](../PHASE-0.1-FINAL-VALIDATION.md) |
| UPI / cash / finalize / webhooks | [payment-architecture.md](./payment-architecture.md) |
| Order states / access token | [order-lifecycle.md](./order-lifecycle.md) |
| Tokens / kitchen / print / realtime / offline | matching `docs/*` when that phase starts |

## 12. Status

Phase 0 architecture **approved** (including 0.1 HMAC key storage and account-scoped PSP ids). Phase 1 foundation is implemented and approved. Phase 2 menu/catalog is implemented and remediated in `apps/api` + `apps/admin` (see `PHASE-2-REMEDIATION-REPORT.md`). Phase 3 anonymous ordering is implemented in `apps/api` + `apps/kiosk` (see `PHASE-3-IMPLEMENTATION-REPORT.md`) and focused remediation is in `PHASE-3-REMEDIATION-REPORT.md`: draft cart, stable line IDs, committed `REPRICE_REQUIRED`, catalogKey location prices, and place through `AWAITING_PAYMENT`.

Phase 4 payments and tokens are implemented in `apps/api` + `apps/kiosk` (see `PHASE-4-IMPLEMENTATION-REPORT.md` and `PHASE-4-SELF-REVIEW.md`) and remediated in `PHASE-4-REMEDIATION-REPORT.md`: MOCK UPI, cash confirm, webhook inbox (`processed_at` ack), `CAPTURED_MISMATCH`, durable mock-provider state, `PaymentFinalizationService.finalizeCapturedPayment`, location-timezone tokens.

Phase 5 kitchen / KDS / token display is implemented in `apps/api` + `apps/kitchen` + `apps/token-display` (see `PHASE-5-IMPLEMENTATION-REPORT.md` and `PHASE-5-REMEDIATION-REPORT.md`). **Authoritative kitchen writer:** `KitchenProvisioningService.provisionOrder` after durable `OrderConfirmed`. `PaymentFinalizationService` remains the only paid-order finalizer and does **not** insert kitchen tasks. Task states: `QUEUED` / `IN_PROGRESS` / `COMPLETED` / `CANCELLED`. Order fulfillment: `CONFIRMED` → `PREPARING` → `READY` (READY = ≥1 required task and all required completed). Device browser WS uses a short-lived ticket (`POST /devices/me/ws-ticket`), never HMAC query params. Recovery paginates and backs off failed rows. Token-display voice = server `voiceAnnouncementEnabled` AND local toggle. V1 realtime is API-process-local; worker provision may not push WS — KDS GET/poll/reconnect is accepted. See [ADR 0018](./adr/0018-kitchen-provisioning-downstream.md).

Phase 6 printing / receipts / KOT / mock notifications are implemented (see `PHASE-6-IMPLEMENTATION-REPORT.md`). Print and notify are downstream of durable outbox events and must not roll back paid/kitchen state.

Phase 7 Razorpay is implemented (see `PHASE-7-IMPLEMENTATION-REPORT.md` and `PHASE-7-REMEDIATION-REPORT.md`). Create is TX1 → network → TX2. Create timeout is provider-create `UNCERTAIN`, never paid. Retry recovers by receipt before another provider POST. Razorpay webhook secret is not the API key secret. Reconciliation lists ids, queries the provider **outside** the tenant TX, then re-reads and calls `finalizeCapturedPayment`. Browser checkout is UX only. **Do not start Phase 8.**

**Rate limiting:** in-process `MemoryRateLimiter` is **best-effort abuse protection** for login, pairing redeem, pairing-code issuance, catalog sessions, public order mutations, and payment creates. Restart clears counters. Multi-instance production must replace the store (PostgreSQL first; Redis only if a later ADR requires it). Never store password, pairing-code, or `orderAccessToken` plaintext in rate-limit keys.

**Future KEK re-encryption (not built):** add a maintenance command/job that re-wraps `devices.credential_key_ciphertext` (and `qr_signing_keys`) under a new `DEVICE_KEY_VERSION` without changing the device HMAC key. Do not invent a secret-manager product in Phase 1.

**AI rule:** `implementation-context.md` → one relevant doc/ADR → implement.
