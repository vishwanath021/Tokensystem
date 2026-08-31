# PHASE 0 — Architecture Review

**Product:** TokenSystem — self-ordering + token + payment + kitchen platform for Indian tiffin centers and restaurants  
**Date:** 2026-08-30  
**Status:** Remediation applied to **source** architecture documents. See [PHASE-0-REMEDIATION-REPORT.md](./PHASE-0-REMEDIATION-REPORT.md) and [PHASE-0-REMEDIATION-VALIDATION.md](./PHASE-0-REMEDIATION-VALIDATION.md).  
**Phase 1:** Not started. Do not start until external review.

---

## Changelog (this file)

**2026-08-30 (remediation):** Source docs were patched. This review is no longer the override. §31 is **historical** (what the self-review demanded). Authoritative behavior lives in `docs/*.md`.

**2026-08-30 (self-review):** Status set to requires remediation; §31 added as a temporary override. Superseded by the remediation pass.

---

## 0. Self-review outcome

The original pack was directionally right but not safe to implement. Those gaps were remediated in the **source** documents.

Follow [docs/architecture.md](./docs/architecture.md), [docs/payment-architecture.md](./docs/payment-architecture.md), [docs/order-lifecycle.md](./docs/order-lifecycle.md), [docs/database-design.md](./docs/database-design.md), [docs/security.md](./docs/security.md), [docs/kitchen-architecture.md](./docs/kitchen-architecture.md) — not §31.

Self-review (historical): [PHASE-0-SELF-REVIEW.md](./PHASE-0-SELF-REVIEW.md).  
Remediation: [PHASE-0-REMEDIATION-REPORT.md](./PHASE-0-REMEDIATION-REPORT.md).  
Validation: [PHASE-0-REMEDIATION-VALIDATION.md](./PHASE-0-REMEDIATION-VALIDATION.md).

---

## 1. Executive summary

TokenSystem is designed as a **modular monolith**: one Fastify API, one PostgreSQL database, several thin React clients (kiosk, cashier, kitchen, token display, admin). Customers order **anonymously** from cheap Android tablets or their phones, pay by **UPI (provider-verified)** or **cash (cashier-confirmed)**, receive a **short daily token**, and wait while kitchen stations and a TV board do the rest.

Those problems are now specified in the source architecture: `finalizeCapturedPayment`, inbox-in-transaction + 200-only-when-finalized, partial uniques, application orchestrators, RLS, HMAC devices, `orderAccessToken`, `provider_accounts`.

Kafka, Kubernetes, and microservices remain absent.

**Ask:** external review of the remediated docs. Do not start Phase 1 until that review.

---

## 2. Product understanding

Primary venues: tiffin centers, QSR, bakeries, tea/snack shops, canteens, food courts, takeaway. Hardware: ₹5k–8k tablets, existing PCs/TVs, cheap ESC/POS printers, customer phones. Not ₹60k kiosks.

The product is a **platform** (menu, order, pay, token, cashier, KDS, print, token TV, QR mobile, notify, report) with the kiosk as one channel.

Default customer: no account, no name, no email, no phone. Identity is optional. The order and token are the transaction.

Lunch rush: 20–50 people, many devices, one backend, no duplicate orders/payments/tokens/prints.

---

## 3. Architecture diagram

Canonical diagram: [docs/architecture.md](./docs/architecture.md) §1 (application orchestrators; PaymentProvider outside domain; outbox does not create kitchen tasks).

```mermaid
flowchart TB
  clients[Clients] --> HTTP[HTTP / WS]
  HTTP --> App[Checkout / PaymentFinalization]
  App --> Dom[Ordering Payment Token Kitchen Print Audit]
  App --> Outbox
  PayPort[PaymentProvider adapters]
  Dom -.-> PayPort
  Outbox --> RT[Realtime / Notify / Print I/O]
```

---

## 4. Domain / module boundaries

| Module | Independent? | Owns |
|---|---|---|
| Tenant | Yes | Org, restaurant, location, capabilities |
| Identity/Access | Yes | Users, RBAC, sessions |
| Device | Yes | Registry, credentials, heartbeat |
| Menu | Yes | Catalog, schedules, availability, prices |
| Ordering | Yes | Orders, placement, order transitions |
| Payment | Yes | Payment aggregate + provider port |
| Token | Yes | Sequences + allocation |
| Kitchen | Yes | Stations, tasks, derived readiness |
| Printing | Yes | Printers, jobs, print port |
| Notification | Yes | Jobs + notify port |
| Customer Display | No — read model + WS topic | — |
| Reporting | Thin read module | Queries only |
| Audit | Yes | Append-only log |
| Realtime | Infrastructure | Gateway |

Communication: **in-process commands** for consistent writes; **outbox events** for side effects. Kitchen **tasks are created in the confirmation transaction**. Prints and notifications are queued, not blocking.

---

## 5. Dependency direction

```text
UI apps → HTTP adapters → application services → domain modules → ports
                                              ↘ Prisma / outbox
Adapters implement ports. They do not own business rules.

Ordering → Menu, Payment, Token, Tenant, Audit
Payment  → PaymentProvider (not Razorpay types)
Kitchen  → events + task commands (not Payment)
Printing → PrintAdapter (not OrderService)
```

Forbidden: client-authoritative prices, tokens, or payment success; tenant IDs trusted from the body; adapters calling each other.

---

## 6. Monorepo structure

Recommended (narrower than the brief):

```text
apps/api
apps/kiosk              # also serves CUSTOMER_MOBILE shell
apps/admin
apps/kitchen
apps/cashier
apps/token-display
packages/shared
packages/ui             # only when needed
docs/
docs/adr/
infra/
```

Payments/printing/notifications stay **folders inside `apps/api`** until a second process must import them. See [docs/adr/0010-monorepo-layout.md](./docs/adr/0010-monorepo-layout.md).

This tree is **not created** in Phase 0.

---

## 7. Database / table summary

PostgreSQL. Money = `BIGINT` paise. Timestamps = `timestamptz` UTC. "Today" = location IANA timezone.

| Table | Purpose |
|---|---|
| organizations, restaurants, locations, location_settings | Tenancy + capabilities |
| users, roles, permissions, role_permissions, user_roles | RBAC |
| devices | Hardware / app endpoints |
| customers | Optional identity |
| tax_rates, menus, menu_schedules, categories, menu_items, item_variants, modifier_groups, modifiers, menu_item_modifier_groups, item_availability, location_item_prices | Catalog |
| kitchen_stations, item_station_routes, kitchen_tasks | KDS |
| orders, order_items, order_item_modifiers, order_status_history, order_number_sequences | Commerce |
| payments, payment_events, refunds | Money |
| token_sequences, tokens | Customer numbers |
| printers, print_jobs | Queue |
| notifications | Optional outbound |
| outbox_events, inbox_events, idempotency_keys | Reliability |
| audit_logs | Compliance |

Critical uniques: token `(location, period, number)`, token `order_id`, payment `(provider_account_id, provider_payment_id)`, inbox `(provider_account_id, provider_event_id)`, print `idempotency_key`, HTTP idempotency.

Full field lists: [docs/database-design.md](./docs/database-design.md). **No migration applied.**

---

## 8. Order state machine

Payment-named statuses live on **Payment**, not Order.

**Order:** `DRAFT` → `AWAITING_PAYMENT` → `CONFIRMED` → `ACCEPTED` → `PREPARING` → `PARTIALLY_READY` → `READY` → `COMPLETED`  
Terminal: `CANCELLED`, `EXPIRED`.

Invalid: confirm without payment success; kitchen seeing unpaid; second token; client-chosen status.

Confirm side effects (one transaction): token, kitchen tasks, print jobs, outbox, history.

Details: [docs/order-lifecycle.md](./docs/order-lifecycle.md).

---

## 9. Payment state machine

**Payment:** `CREATED` → `PENDING` → `SUCCEEDED` | `FAILED` | `CANCELLED` → refund states `REFUND_PENDING` / `PARTIALLY_REFUNDED` / `REFUNDED`.

UPI confirmation = verified webhook or poll. Cash confirmation = cashier with permission. Frontend success is a hint to poll.

Port: `createPayment`, `getPaymentStatus`, `verifyWebhook`, `refundPayment`.

---

## 10. Token concurrency design

- Token ≠ PK. Example: UUID order, `ORD-20260830-00152`, token `57`.
- Reset: daily by default, location-local date.
- Allocate only on payment success, inside the confirm transaction.
- `token_sequences` upsert increments under a row lock.
- Unique `(location_id, period_key, token_number)` + unique `order_id`.
- No `MAX()+1`, no client tokens, no Redis as source of truth.

Duplicate tokens are prevented by lock + unique indexes + confirm idempotency.

---

## 11. Payment webhook / idempotency strategy

1. Verify signature on raw body. Invalid → 4xx.
2. Insert `inbox_events (provider, provider_event_id)` uniquely.
3. Duplicate → 200, no work.
4. Amount must match.
5. Same DB transaction: inbox + payment SUCCEEDED + order confirm + token + tasks + print_jobs + outbox.
6. Already SUCCEEDED → 200.
7. 5xx only if we need the provider to retry an unfinished confirm.

Place-order and cashier confirm use `Idempotency-Key`.

---

## 12. Event / outbox strategy

Events include `OrderCreated`, `PaymentInitiated`, `PaymentConfirmed`, `PaymentFailed`, `OrderConfirmed`, `TokenAllocated`, `OrderPreparing`, `OrderReady`, `OrderCompleted`, `ItemAvailabilityChanged`, `PrintRequested`, `PrintCompleted`, `PrintFailed`, plus kitchen/refund/cancel variants.

**Mechanism:** transactional outbox + poller + in-process handlers. At-least-once. Idempotent handlers.

**Why outbox:** crash between commit and "tell kitchen/print/ws" would otherwise drop work. Dual-write to Redis/Kafka from the request is worse.

**Why not Kafka now:** one process, one DB, small team. The event *types* stay stable so a broker can replace the dispatcher later.

---

## 13. Kitchen design

Stations (IDLI, DOSA, FRY, BEVERAGE, PACKING) configured per location. Items route via `item_station_routes`. One order / one token / N tasks.

Cooks update tasks (`NEW` → `ACCEPTED` → `PREPARING` → `READY`). Order status is **derived**. READY iff all `is_required_for_ready` tasks are READY. PACKING can wait on food stations.

Unpaid orders never appear.

---

## 14. Printer architecture

Printing module + `print_jobs` queue + `PrintAdapter` port. Agents on the LAN claim jobs (Bluetooth/USB/LAN ESC/POS). API does not block confirm on print. Retry, claim timeout, reprint (new job, audited). First receipt/KOT idempotency keys prevent duplicates; reprints are explicit.

---

## 15. Realtime architecture

WebSockets on the API, auth on upgrade, location topics from credentials. Messages are hints with `eventId` + version. **Reconnect = refetch snapshot.** DB is truth. Voice is a TV client of `OrderReady`. Second API instance later adds Redis pub/sub behind the same gateway.

---

## 16. Multi-tenancy strategy

Org → Restaurant → Location. Isolation root = `organization_id`. Operational scope = `location_id`.

Tenant context from **device / session / signed QR / provider account**, never from an untrusted body field. Repositories always `WHERE organization_id = ctx`. Cross-tenant id → 404.

---

## 17. Security strategy

- Staff: session/JWT + RBAC + scopes.
- Device: paired secret, hashed, revocable; type-limited routes.
- Mobile QR: signed location token, rate-limited.
- Webhooks: signature only.
- Zod at boundary; helmet; TLS; rate limits on login/place/pair.
- Structured logs without secrets.
- Audit on price, availability, cash, refund, cancel, reprint, override, config, device, roles.
- Kiosk cannot perform admin actions even if the app is tampered.

---

## 18. Plugin architecture

| Extension | How |
|---|---|
| Payment provider | New `PaymentProvider` adapter + config |
| Printer | New `PrintAdapter` + `adapter_type` |
| Notification | New `NotificationProvider` |
| Ordering channel | New channel enum + HTTP adapter; same Ordering service |
| Kitchen station | Data row, not a deploy |
| Language | Message catalogs in UIs; payloads already have `locale` |

No abstraction for its own sake: we do not port-wrap Prisma or invent a generic workflow engine.

---

## 19. Offline assumptions

V1: cache menu/images; reconnect + snapshot; idempotent place retry; **never** local UPI success; **never** offline token mint. Total outage → paper tokens / counter. Full offline POS is deferred (token clock cannot split safely without reserved ranges).

---

## 20. Testing strategy

Vitest (unit/domain/API) + real Postgres for races + Playwright for three journeys (UPI mock, cash, kitchen→TV). Mandatory cases: duplicate webhook, concurrent tokens, tenant isolation, sold-out, schedules, multi-station, printer offline, reconnect.

---

## 21. Deployment recommendation

Docker Compose: `api`, `postgres`, reverse proxy. Frontends static. Outbox worker in-process. Managed Postgres backups. Health live/ready. Scale vertically first. Printer agents stay on-prem LAN.

---

## 22. Architecture decisions made

| ADR | Decision |
|---|---|
| 0001 | Modular monolith |
| 0002 | Org → restaurant → location |
| 0003 | PostgreSQL + Prisma |
| 0004 | Transactional outbox, no Kafka |
| 0005 | PaymentProvider port |
| 0006 | Integer paise |
| 0007 | Sequence row lock for tokens |
| 0008 | Anonymous ordering |
| 0009 | WebSockets as hints |
| 0010 | Small monorepo |
| 0011 | Location capabilities object |
| 0012 | Decoupled print queue |
| 0013 | Checkout / finalize orchestrators |
| 0014 | Provider accounts |
| 0015 | Device HMAC and QR kid |
| 0016 | Staff login with organization slug |
| 0017 | Organization-level RLS |

Also: payment statuses not copied onto orders; customer mobile is a channel of the kiosk app; kitchen tasks created only in finalize; static shop QR is not auto-reconciled.

---

## 23. Assumptions made

- V1 currency is INR only; timezone almost always `Asia/Kolkata`.
- Tax display is inclusive with breakup stored on lines.
- One active published menu per location is enough to start (schema allows more).
- Variant prices are absolute, not deltas.
- Quantity is not split across kitchen tickets in V1.
- A single API instance suffices for early tenants.
- Owners will accept a PSP for automatic UPI (fees) rather than a laminated QR.
- Customers will tolerate going to the cashier for cash.
- English UI first; strings will be externalizable.
- Device WebViews can keep a device secret reasonably well for V1.
- Paper fallback is acceptable for multi-hour outages.

---

## 24. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| Owners insist on static PhonePe QR auto-match | High (product) | Document impossibility; offer manual mark-paid or PSP |
| Webhook delays after customer pays | High | Poll `getPaymentStatus`; recovery UI; cashier lookup |
| Stolen/shared kiosk tablet | Medium | Revoke device; limited grants |
| Sequence row contention at extreme burst | Low–med | One row per location-day is fine at 50; partition later if needed |
| Print agent not installed | Medium | KDS-only mode via capabilities |
| Prisma BigInt JSON | Low | Serialize strings in `packages/shared` |
| Staff 2FA missing at first real money | Medium | Schedule immediately after Phase 7 |
| Split-brain if someone marks payment SUCCEEDED outside confirm txn | High | **Superseded:** treat as defect in current docs (H1). Orchestrator must own one transaction. |
| Scope creep into delivery/ERP | High | Roadmap freeze |
| Late webhook after EXPIRED/CANCELLED | **Critical** | Reopen unpaid-expired order on verified capture (C1) |
| Webhook 200 while finalize incomplete | **Critical** | 200 only after CONFIRMED; else 5xx (C2) |
| Two SUCCEEDED payments per order | **Critical** | Partial unique indexes (C3) |
| Dual kitchen-task writers | High | Create tasks only in finalize (H2) |
| Vacuous READY / cancel-as-COMPLETED | High | Require ≥1 required task; distinct CANCELLED (H3) |
| Missing provider_accounts | High | Add table; webhook per merchant secret (H4) |
| Shared kiosk latest-order / mobile IDOR | High | orderAccessToken (H5) |
| Raw device secret / global QR key | High | HMAC + per-org QR keys (H6) |
| App-only tenant isolation | High | RLS in Phase 1 (H9) |
| Second PENDING UPI while first is live | High | One live-attempt unique (H7) |
| Expiry job vs cashier confirm | High | Same row lock (H8) |
| Outbox double-dispatch with worker process | High | SKIP LOCKED claim (H10) |
| Staff login email without org | High | Slug + email (H11) |
| Webhook event id missing/unstable | High | Deterministic adapter eventId (H12) |
| Restaurant-scope reads sibling brand | High | canAccessLocation walk (H13) |

---

## 25. Open questions

1. First production PSP: Razorpay or Cashfree?
2. Should kiosk always print receipts, or only on button? (capability can default either way)
3. Auto-accept kitchen tickets vs mandatory accept tap?
4. Ready-uncollected timeout: stay READY forever or alert-only?
5. Is `placeAndTakeCash` required on day one of cashier?
6. Brand-level menu templates in Phase 2 or copy-paste per location?
7. Session cookies vs JWT for staff browsers?
8. Do we need a separate `apps/printer-agent` in Phase 6 or a cashier-side agent first?
9. Platform operator tenancy (internal admin) timeline?
10. GST invoice legal format vs simple receipt for V1?
11. Staff login: `organizationSlug + email` vs platform-unique email? (H11 — must pick during remediation)

These still block some Phase 2–6 details. C1–C3 / H1–H13 are addressed in source docs (see remediation report). Staff login model is decided: `organizationSlug + email + password` (ADR 0016).

---

## 26. MVP features

- Org / restaurant / location + capabilities
- Staff login + cashier/manager/kitchen roles
- Device pairing (kiosk, kitchen, TV, cashier)
- Menu with categories, items, variants, add-ons, prices, tax, images, sold-out, schedules
- Anonymous kiosk + mobile QR + cashier channels
- Dine-in / takeaway when enabled
- UPI via Mock then one live provider
- Cash pending → cashier confirm
- Token allocate on confirm, daily reset
- Kitchen stations + KDS
- Token display (+ optional voice)
- Print queue + receipt/KOT when enabled
- Idempotent webhooks and place
- Audit of sensitive actions
- Basic today-sales report
- Realtime updates with refetch

---

## 27. Deferred features

- Microservices, Kafka, Kubernetes
- Delivery, waiter, table management, aggregator ingest
- Customer accounts, OTP walls, loyalty, wallets
- Offline token issuance / offline UPI
- Automatic static UPI QR reconciliation
- Inventory, recipes, accounting
- Multi-currency, multi-language UI (architecture allows later)
- 2FA, SSO
- Brand master-menu inheritance
- Cloud-connected proprietary printers as the only path

---

## 28. Phase 1 recommendation

**After external approval only.** Foundation as in [docs/implementation-roadmap.md](./docs/implementation-roadmap.md): monorepo, Prisma in `apps/api`, RLS, `provider_accounts`, org-slug login, HMAC devices, outbox claim, isolation tests.

**Do not** implement kiosk UI, Razorpay, or full order/payment in Phase 1.

---

## 29. Exact files created

```text
README.md
PHASE-0-ARCHITECTURE-REVIEW.md
PHASE-0-SELF-REVIEW.md
PHASE-0-REMEDIATION-REPORT.md
PHASE-0-REMEDIATION-VALIDATION.md
docs/README.md
docs/product-requirements.md
docs/architecture.md
docs/domain-model.md
docs/database-design.md
docs/order-lifecycle.md
docs/payment-architecture.md
docs/token-design.md
docs/kitchen-architecture.md
docs/printing-architecture.md
docs/realtime-architecture.md
docs/multi-tenancy.md
docs/security.md
docs/offline-strategy.md
docs/testing-strategy.md
docs/deployment-architecture.md
docs/implementation-roadmap.md
docs/adr/README.md
docs/adr/0001-modular-monolith.md
docs/adr/0002-organization-restaurant-location.md
docs/adr/0003-prisma-postgresql.md
docs/adr/0004-transactional-outbox.md
docs/adr/0005-payment-provider-port.md
docs/adr/0006-money-as-integer-paise.md
docs/adr/0007-token-sequence-locking.md
docs/adr/0008-anonymous-ordering.md
docs/adr/0009-websockets-for-realtime.md
docs/adr/0010-monorepo-layout.md
docs/adr/0011-location-capabilities.md
docs/adr/0012-print-queue-decoupling.md
docs/adr/0013-checkout-finalization-orchestrator.md
docs/adr/0014-provider-accounts.md
docs/adr/0015-device-and-qr-auth.md
docs/adr/0016-staff-login-org-slug.md
docs/adr/0017-postgres-rls.md
```

No `apps/`, no `packages/`, no Prisma schema, no UI, no SDKs, no executable migrations.

---

## 30. Phase 0 implementation statement

**No production functionality was implemented during Phase 0.**

This phase produced architecture and design documentation only. There is no application source, no user interface, no payment SDK integration, and no database migration to run. TypeScript snippets in the docs are non-executable sketches. SQL fragments are marked as documentation examples.

**No production functionality was implemented in remediation.** Documentation only.

**Stop. Do not begin Phase 1 until external architecture review.**

---

## 31. Binding corrections — HISTORICAL (superseded)

This section was a **temporary override** after self-review. It is **not** authoritative anymore. Implementers must follow the source documents listed in “Overrides” as patched on 2026-08-30.

Kept below so the remediation trail is visible.

| ID | Binding rule | Overrides |
|---|---|---|
| C1 | `finalizeCapturedPayment` reopens `EXPIRED`/`CANCELLED` (never confirmed) on verified capture; always yields token + kitchen tasks. | `docs/order-lifecycle.md` §6 step 3; this file §8 |
| C2 | Inbox insert is in the finalize transaction. HTTP 200 only if payment `SUCCEEDED` **and** order `CONFIRMED+`. In-flight or incomplete → 5xx. Reconciliation worker is mandatory. | `docs/payment-architecture.md` §5; this file §11 |
| C3 | Partial uniques: one `SUCCEEDED` per order; one `CREATED`/`PENDING` per order. Second capture is refund-required, not ignored. | `docs/database-design.md` §4.24; `docs/payment-architecture.md` §11 |
| H1 | Application orchestrator `FinalizePayment` / `Checkout` owns the transaction. Payment does not commit `SUCCEEDED` alone. Ordering does not assert pre-committed success. Modules do not import each other for this flow. | `docs/architecture.md` §4–5; `docs/order-lifecycle.md` §6; this file §4–5 |
| H2 | Kitchen tasks created only in finalize. Outbox does not insert tasks. | `docs/architecture.md` Outbox→Kitchen; `docs/kitchen-architecture.md` |
| H3 | Finalize fails unless ≥1 required task exists (default `MAIN`). Task `CANCELLED` ≠ `COMPLETED`. READY requires `count(required) ≥ 1` and all required fulfilled. | `docs/kitchen-architecture.md` §6; this file §13 |
| H4 | `provider_accounts` is a first-class table. Webhooks verify with that account’s secret and match `organization_id`. | `docs/database-design.md`; `docs/multi-tenancy.md` §6 |
| H5 | Clients read/pay an order only with `orderAccessToken`. No `GET /devices/me/latest-order` on shared kiosks. | `docs/payment-architecture.md` §9; `docs/token-design.md` §10 |
| H6 | Device secret never sent; HMAC + timestamp. QR keys per org (or rotatable `kid`). | `docs/security.md` §2 |
| H7 | New UPI attempt only after prior attempt `FAILED`/`CANCELLED`. | `docs/payment-architecture.md` §11 |
| H8 | Expiry and finalize `SELECT … FOR UPDATE` the same order/payment. | `docs/order-lifecycle.md` §10 |
| H9 | PostgreSQL RLS on `organization_id` in Phase 1, plus app `TenantContext`. | `docs/multi-tenancy.md`; this file §16 |
| H10 | Outbox: `FOR UPDATE SKIP LOCKED` claim. Notification idempotency key NOT NULL. | `docs/database-design.md` §4.33; `docs/deployment-architecture.md` |
| H11 | Staff login is `organizationSlug + email + password` (unless schema is changed to platform-unique email). | `docs/security.md` §2 |
| H12 | Adapter supplies a deterministic webhook `eventId`. | `docs/payment-architecture.md` §3 |
| H13 | `canAccessLocation` walks org → restaurant → location. Restaurant scope does not see sibling brands. | `docs/multi-tenancy.md` §4; `docs/security.md` §3 |

Unchanged and still accepted: modular monolith, integer paise, token sequence lock, static QR non-automation, print I/O after commit, realtime as hint, anonymous default, ports for PSP/print, no Kafka/K8s.

---

See [PHASE-0-REMEDIATION-VALIDATION.md](./PHASE-0-REMEDIATION-VALIDATION.md) for the post-remediation status line.
