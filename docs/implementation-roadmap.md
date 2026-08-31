# Implementation Roadmap

Status: Phase 0 **remediated** — **do not start Phase 1 until external architecture approval**

## Phase 0 (this delivery)

Documentation and ADRs only. No application, no UI, no SDKs, no migrations.

## Phase 1 — Foundation (recommended first build)

Goal: an empty but real platform that can boot, authenticate a device, and isolate tenants.

1. pnpm monorepo skeleton (`apps/api`, `packages/shared`, Compose). Prisma **in `apps/api`**.
2. Prisma schema: tenant, identity, devices, location_settings, **provider_accounts**, **RLS policies**.
3. Fastify: health, logging (`requestId`/`correlationId`), Zod, `TenantContext` + `SET LOCAL`.
4. Staff auth: **`organizationSlug + email + password`** + `canAccessLocation`.
5. Device pairing (single-use TTL) + HMAC request signing with **encrypted signing key at rest** (not Argon2).
6. Location capabilities resolver + `providerAccountId`.
7. Audit log writer.
8. Outbox table + **SKIP LOCKED** claim worker (no-op handlers OK).
9. Vitest + test Postgres + **API and RLS** isolation tests.

**Exit:** `compose up`, migrate, create org/location, pair a device, signed device ping succeeds, replay rejected, org B cannot read org A via SQL under RLS.

## Phase 2 — Menu

- Categories, items, variants, modifiers, prices (paise), tax, images URLs, sold-out, schedules.
- Publish + version.
- Menu read API for kiosk.
- Availability change event + websocket topic.
- Admin menu UI (minimal).

## Phase 3 — Ordering drafts + place

- Draft orders, repricing, availability guards.
- Order numbers.
- Idempotent place.
- Channels KIOSK / CASHIER / CUSTOMER_MOBILE (API only if UI not ready).
- Kiosk browse/cart UI against real API.

## Phase 4 — Payments + tokens + confirm

- Payment module + Mock provider.
- Cash confirm.
- Webhook inbox + idempotency.
- `PaymentFinalizationService.finalizeCapturedPayment` (late capture, inbox-in-txn, one SUCCEEDED, MAIN tasks).
- `orderAccessToken`; no latest-order.
- Required reconciliation worker.
- Reconciliation job.
- Kiosk pay / wait / token screens.
- Cashier unpaid cash queue.

**Do not** add Razorpay until Mock + tests for duplicate webhook and token race are green.

## Phase 5 — Kitchen + token display

- Stations, routing, KDS UI.
- Derived order status.
- Token display app + optional voice.
- Realtime reconnect snapshots.

## Phase 6 — Printing + notifications

- Print queue + mock + local agent.
- Receipt / KOT templates.
- Reprint + audit.
- Notification port + mock; WhatsApp/SMS later.

## Phase 7 — First live provider

- Razorpay **or** Cashfree adapter (pick one).
- Staging merchant.
- Runbook for webhook failures.

## Phase 8 — Reporting + hardening

- Daily sales, item mix, payment mix, prep times.
- Rate limits, backup drill, metrics endpoint.
- Playwright critical flows.

## Deferred (explicitly not Phase 1)

- Microservices, Kafka, Kubernetes
- Delivery, waiter, table QR, aggregators
- Customer accounts / loyalty
- Offline cash token issue
- Automatic static PhonePe QR reconciliation
- Multi-language (keep strings externalizable)
- 2FA (schedule soon after first real money)
- Brand master-menu inheritance
- Inventory

## Phase 1 recommendation (short)

After **external** architecture approval, implement **Phase 1 Foundation only**. Resist building kiosk UI and Razorpay in the same sprint. Finalize, RLS, and HMAC are expensive to retrofit — they are in Phase 1 schema/auth, not Phase 4 afterthoughts.

After Phase 1, Phase 2–4 can proceed incrementally without redesigning tables or module boundaries.
