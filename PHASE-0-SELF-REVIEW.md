# PHASE 0 — Independent Architecture Self-Review

**Reviewer posture:** Principal Architect, independent of the authoring pass  
**Date:** 2026-08-30  
**Scope:** All Phase 0 documentation in this repository. No Phase 1 implementation.  
**Method:** Adversarial review. Existing decisions are not assumed correct.

---

## Verdict

The Phase 0 pack is a strong first design for a modular monolith: money as paise, tokens as a locked sequence, static UPI QR treated honestly, printers decoupled from confirmation, and frontends denied payment authority.

It is **not** ready for external review as-is.

Three confirmation-path defects can lose or double-charge a paid customer. Several isolation and authorization holes will force a redesign before 20–100 locations. Source documents also contradict each other on who finalizes a payment and who creates kitchen tasks.

**PHASE 0 STATUS: REQUIRES REMEDIATION**

Do not start Phase 1 until the CRITICAL and HIGH items below are written into the architecture as binding rules (not only listed as risks).

---

## What is sound (do not “fix” these)

| Area | Assessment |
|---|---|
| Modular monolith, no Kafka/K8s | Correct for this product and team |
| Package layout (`apps/*` + `packages/shared`) | Avoids premature fragmentation |
| Payment / print ports | Directionally right; payment port is the better of the two |
| Integer paise + location timezone | Correct |
| Token `INSERT … ON CONFLICT` + unique pair | Correct concurrency core |
| Static shop QR cannot auto-map to orders | Correct and important |
| Offline: never local UPI success, never local tokens | Correct |
| Print queue + reprint, order stays CONFIRMED | Correct intent |
| Realtime as hint + snapshot refetch | Correct |
| Anonymous default, channel enum for future TABLE_QR/WAITER/API | Correct |
| Capabilities owned by Tenant | Correct vs scattered env flags |

Overengineering is **not** the main failure mode. The main failure mode is **underspecified money finalization and tenant/device authorization**.

---

## Checklist (requested inspections)

| # | Inspection | Result |
|---|---|---|
| 1 | Unnecessary overengineering | **Mostly avoided.** Residual: dual idempotency stores, full permission tables, `location_item_prices` in V1. See M3, M11, M12. |
| 2 | Missing domain boundaries | **Yes.** No Checkout/Finalize orchestrator. Notification port unspecified. `provider_accounts` referenced but not modeled. See H1, H4, M1. |
| 3 | Circular dependencies | **Yes.** Payment invokes Ordering confirm; Ordering depends on Payment; Outbox also enters Kitchen. See H1, H2. |
| 4 | Excessive package fragmentation | **No.** ADR 0010 is the right call. Residual contradiction: `packages/database` still mentioned. See M9. |
| 5 | Vendor lock-in | **Low on PSP/print.** Mild Prisma lock-in (acceptable). Hosted `checkoutPayload: unknown` can leak Razorpay into the UI. See M8. |
| 6 | Payment-provider coupling | **Port is clean; operations are not.** No merchant-account aggregate; webhook routing incomplete. See H4. |
| 7 | Printer-provider coupling | **Acceptable.** Agent-on-LAN is correct. Confirm-vs-print transaction wording conflicts. See M14. |
| 8 | Notification-provider coupling | **Weak.** Named as a port, never specified. See M1. |
| 9 | UI owning business logic | **Prevented in writing.** Recovery via `latest-order` on a shared kiosk reintroduces client-session authority. See H5. |
| 10 | Weak multi-tenancy isolation | **App-only WHERE is not enough** for “impossible leakage.” No RLS. `inbox_events` has no tenant column. See H4, H9. |
| 11 | Cross-restaurant/location leakage | **Scope walk underspecified.** IDOR on order read for mobile QR. See H5, H13. |
| 12 | Weak token concurrency | **Core design is good.** Residual: finalize rollback/retry and late-pay paths. See C1, H1. |
| 13 | Duplicate orders | **Idempotent place is specified.** Missing: persist key before request is good; two PENDING payments still possible. See H7. |
| 14 | Duplicate payments | **Not constrained in the database.** Application guard only. See C3, H7. |
| 15 | Duplicate webhooks | **Unique inbox is right; 200-on-in-flight is wrong.** See C2, H12. |
| 16 | Payment success / DB failure | **Retry story exists; EXPIRED+paid does not.** See C1, H1. |
| 17 | Transaction boundaries | **Contradictory.** SUCCEEDED asserted before it is written; print optional in/out of txn. See H1, M14. |
| 18 | Event-delivery reliability | **Outbox is justified.** Claim/SKIP LOCKED missing. See H10. |
| 19 | Incorrect/absent outbox | **Present and appropriate.** Misused if Kitchen **inserts** tasks from `OrderConfirmed`. See H2. |
| 20 | Kitchen multi-station consistency | **Rules exist; cancel/empty-R holes.** See H3. |
| 21 | READY prematurely | **Yes, if R is empty or cancelled tasks look fulfilled.** See H3. |
| 22 | Printer failure affecting paid orders | **Intent is correct.** Same-txn print insert can still roll back confirm. See M14. |
| 23 | Realtime as durable state | **Correctly forbidden.** |
| 24 | Offline-payment safety | **Correctly forbidden.** |
| 25 | Static UPI QR assumptions | **Correct. No remediation.** |
| 26 | Weak device authorization | **Yes.** Raw secret allowed; shared-device recovery; global QR key. See H5, H6. |
| 27 | Incorrect money representation | **Correct (paise).** Rounding rules missing. See M2. |
| 28 | Missing database indexes | **Some.** See M4. |
| 29 | Missing unique constraints | **Yes — one SUCCEEDED payment; one live PENDING attempt.** See C3, H7. |
| 30 | Race conditions | **Several material ones.** Webhook/poll, expiry/confirm, dual PENDING, vacuous READY, outbox double-dispatch. |
| 31 | Missing audit | **Entity exists; cash/confirm path does not require a row.** See M7. |
| 32 | Missing observability / correlation | **Log fields listed; no `correlation_id` on aggregates.** See M6. |
| 33 | Weak security boundaries | **Staff login tenant, IDOR, device secret, RLS.** See H5, H6, H9, H11. |
| 34 | Feature-flag sprawl | **Mostly contained.** `upiProvider` not on `location_settings`. See M12. |
| 35 | Scalability assumptions | **One API + in-process WS is fine for early tenants.** Merchant accounts, RLS, outbox claiming needed before 20–100 locations. See H4, H9, H10, M15. |
| 36 | Features too early | **Mild.** Six app names, brand price overrides, rich RBAC. Roadmap Phase 1 is appropriately thin. |
| 37 | Redesign after 20–100 locations | **Yes if `provider_accounts`, RLS, and finalize semantics stay missing.** Hierarchy itself will not force a remodel. |

---

## Capability support (required platform surfaces)

| Capability | Supported by design? | Caveat |
|---|---|---|
| Multiple kiosks at once | Yes | Token sequence + place idempotency. Device `latest-order` is unsafe (H5). |
| Customer mobile ordering | Yes as channel | QR is a public capability token; order read must be session-scoped (H5). |
| Cashier orders | Yes | Expiry vs confirm race (H8). |
| Anonymous customers | Yes | Sound. |
| Multiple kitchen screens | Yes | Task CAS specified; missing `version` / cancel status (H3, M13). |
| Kitchen printers | Yes | Queue + per-station KOT keys. |
| Receipt printers | Yes | Same queue. |
| Optional SMS/WhatsApp | Stated, not designed | No NotificationProvider interface (M1). |
| Multiple locations | Hierarchy yes | Authz walk + RLS gaps (H9, H13). |
| Multiple payment providers | Port yes | No merchant account table (H4). |
| Future ordering channels | Enum + domain-on-server | Sound. |

---

## CRITICAL issues

### C1 — Paid order after EXPIRE/CANCEL has no fulfillment path

**Problem.**  
`order-lifecycle.md` confirmation step 3: if the order is not `AWAITING_PAYMENT`, error and alert. Expiry/TTL moves unpaid orders to `EXPIRED` / `CANCELLED`. UPI webhooks and reconciliation polls commonly arrive **after** that TTL. There is no specified transition `EXPIRED + captured payment → CONFIRMED`.

**Impact.**  
Money is taken. No token. Kitchen never sees the ticket. The customer is told to see the cashier; the cashier looks up an expired unpaid-looking order. This violates the product invariant “a paid customer must never lose their order.”

**Recommended correction.**  
Define a single `finalizeCapturedPayment(paymentId)` that:

1. Locks payment and order.
2. If order is `AWAITING_PAYMENT`, confirm as designed.
3. If order is `EXPIRED` or `CANCELLED` **and never confirmed** and payment is a verified capture: **reopen** to `CONFIRMED`, allocate token, create tasks. Audit `UNEXPIRE_ON_CAPTURE`.
4. If order is already `CONFIRMED+`, no-op.
5. Never leave `payments` captured without a fulfillment path.

**Affected.**  
`docs/order-lifecycle.md`, `docs/payment-architecture.md` §8, `PHASE-0-ARCHITECTURE-REVIEW.md` §8/§11, `docs/testing-strategy.md` (add late-webhook-after-expiry).

---

### C2 — Duplicate webhook may be acknowledged before finalize commits

**Problem.**  
`payment-architecture.md` §5 step 3: unique violation on `inbox_events` → treat as “already processed **or in-flight**” and **return 200**. The same section allows inserting inbox **before** confirmation. A second delivery that 200s while the first transaction is unfinished, or after inbox committed and finalize crashed, tells the provider to **stop retrying**.

PostgreSQL will block a second `INSERT` on an uncommitted unique row (same-txn design). The written algorithm still says 200 on in-flight. Implementers will copy the algorithm.

**Impact.**  
Captured payment, no confirm, no token, provider will not retry. Reconciliation becomes the only safety net; it is described as a dashboard, not a required worker with SLO.

**Recommended correction.**

- Inbox insert lives in the **same transaction** as finalize. No “received-only” inbox row.
- HTTP 200 only after: payment is `SUCCEEDED` **and** order is `CONFIRMED` or later (or a recorded terminal failure that must not retry).
- Unique violation: load payment+order; if not finalized → **5xx** (or 409 mapped to 5xx for the provider).
- Reconciliation worker is **mandatory**, not optional ops: every `PENDING` with a `provider_payment_id` older than N minutes is polled until terminal + finalized.

**Affected.**  
`docs/payment-architecture.md` §5–8, `docs/testing-strategy.md` (parallel webhook + crash-after-inbox), `PHASE-0-ARCHITECTURE-REVIEW.md` §11.

---

### C3 — Two SUCCEEDED payments on one order are allowed by the schema

**Problem.**  
Multiple `payments` rows per order are allowed (retries). The only control is “partial unique **or** application guard.” There is no unique index. Two PENDING UPI attempts can both be paid (customer retries, two QRs, delayed webhooks). Confirm is idempotent on the **order**, so the second capture still sits `SUCCEEDED` with no automatic refund.

**Impact.**  
Double charge. Support nightmare. At rush hour this is plausible, not theoretical.

**Recommended correction.**

```text
UNIQUE (order_id) WHERE status = 'SUCCEEDED'          -- one capture
UNIQUE (order_id) WHERE status IN ('CREATED','PENDING') -- one live attempt
```

Initiating a new attempt requires the previous attempt `FAILED` or `CANCELLED`. If a second capture still occurs at the provider, record it as `SUCCEEDED_DUPLICATE` / refund-required — **do not** silently ignore money. Reconciliation lists `captured but not the winning payment`.

**Affected.**  
`docs/database-design.md` §4.24 / §5, `docs/payment-architecture.md` §11, `docs/testing-strategy.md`.

---

## HIGH issues

### H1 — Finalize ownership is circular and self-contradictory

**Problem.**  
Payment must not mark `SUCCEEDED` until the same transaction allocates the token. Ordering confirm **asserts payment is already `SUCCEEDED`**. Payment “invokes” Ordering. Ordering already depends on Payment to initiate. Architecture diagram also has Outbox → Kitchen for materialization.

**Impact.**  
Phase 1 implementers will commit `SUCCEEDED` first (the assert forces it), then allocate the token — the exact split-brain the docs warn against. Circular imports will rot module boundaries.

**Recommended correction.**  
Add an **application orchestrator** (`Checkout` / `FinalizePayment`) that is not a domain module:

- `placeOrder`: Ordering + Payment.createPending + (after commit) provider `createPayment`.
- `finalizeCapturedPayment`: lock both aggregates, Payment.markSucceeded, Token.allocate, Kitchen.createTasks, Printing.enqueue, Outbox.append, Audit.append.
- Domain modules do **not** import each other for this flow.

**Affected.**  
`docs/architecture.md` §4–5, `docs/order-lifecycle.md` §6, `docs/payment-architecture.md` §8, `docs/domain-model.md`, `PHASE-0-ARCHITECTURE-REVIEW.md` §4–5.

---

### H2 — Kitchen tasks can be created twice

**Problem.**  
Confirm transaction “materialize kitchen_tasks.” Architecture: Outbox → KitchenMod. Kitchen “reacts to `OrderConfirmed`.” Unique `(order_id, kitchen_station_id)` saves you from duplicates **if** the handler uses insert-ignore; nothing says it must. Two sources of truth for the same write.

**Impact.**  
Duplicate tickets or handler errors during every successful pay. Multi-station consistency becomes accidental.

**Recommended correction.**  
Tasks are created **only** in `finalizeCapturedPayment`. `KitchenTasksCreated` / `OrderConfirmed` wake KDS/print only. Handlers must not insert tasks.

**Affected.**  
`docs/architecture.md` (diagram edge Outbox → Kitchen), `docs/kitchen-architecture.md` §8, `docs/order-lifecycle.md` §6.

---

### H3 — Order can become READY with no real kitchen work

**Problem.**

1. `R` = required tasks that are “not cancelled.” If routing is empty or all stations have `is_required_for_ready = false`, `R` is empty and “all of R are READY” is vacuously true → `READY` immediately after confirm.
2. Cancelled work is `COMPLETED` with optional `close_reason`. A cancelled-as-COMPLETED task can look fulfilled.

**Impact.**  
Token appears on the TV while nobody cooked. Or a cancelled station counts as done and the order goes READY missing a dosa.

**Recommended correction.**

- Confirm must create ≥1 required task (default `MAIN` if routing is off or empty). Zero required tasks is a failed finalize (retryable), not READY.
- Task status `CANCELLED` is distinct from `COMPLETED`.
- READY iff `count(required) >= 1` AND every required task is `READY` or `COMPLETED` with `close_reason = FULFILLED`.

**Affected.**  
`docs/kitchen-architecture.md` §6, `docs/database-design.md` §4.29, `docs/order-lifecycle.md`.

---

### H4 — `provider_accounts` is required and missing

**Problem.**  
`multi-tenancy.md` routes webhooks through `provider_accounts`. That table is not in the database design. `upiProvider` is not a `location_settings` field. Secrets “per merchant” have no home except env — which is one global Razorpay account.

**Impact.**  
At 20–100 locations / many orgs, webhook secrets, settlement, and routing cannot work. Risk of applying org A’s payment to org B if lookup is global on `provider_payment_id` alone (unique is `(provider, provider_payment_id)`, which is global — acceptable only if PSP ids are globally unique **and** the row’s `organization_id` is checked). Without an account table, implementers skip the check.

**Recommended correction.**  
Add `provider_accounts`:

- `id`, `organization_id`, optional `location_id` (null = org default)
- `provider`, `external_merchant_id`, `secret_ref`, `status`
- Unique `(provider, external_merchant_id)`
- Webhook URL uses opaque `account_id`, not `organization_id`
- After signature verify with **that** account’s secret, require `payment.organization_id = account.organization_id`

**Affected.**  
`docs/database-design.md`, `docs/multi-tenancy.md`, `docs/payment-architecture.md` §3, `docs/security.md` §7.

---

### H5 — Order recovery and mobile reads are IDOR / shared-tablet hazards

**Problem.**  
Recovery is `GET /devices/me/latest-order`. A kiosk is shared. Customer B can see customer A’s token, phone (if entered), and payment state. Mobile QR is a location-wide capability token; `GET /orders/:id` is only specified as device-scoped.

**Impact.**  
Privacy leak on the counter tablet. Cross-customer order read if UUIDs leak (receipt photo, printer, websocket). Cashiers need search; kiosks must not be “the last ticket on this iPad.”

**Recommended correction.**

- At `placeOrder`, return an `orderAccessToken` (opaque, TTL, bound to `order_id`).
- Kiosk/mobile may read/pay/poll **that** order only.
- After `COMPLETED`/`EXPIRED` or TTL, drop from the kiosk session.
- Cashier search remains the human recovery path.
- Store `ordering_session_id` on the order for mobile.

**Affected.**  
`docs/payment-architecture.md` §9, `docs/security.md`, `docs/token-design.md` §10, `docs/offline-strategy.md`.

---

### H6 — Device and QR credentials are underspecified

**Problem.**  
Auth header may send the **raw device secret**. No nonce/timestamp. QR signing key is a single env secret for the platform.

**Impact.**  
Stolen WebView storage or a logged header is a standing kiosk credential. A leaked QR key forges ordering tokens for every location.

**Recommended correction.**

- Device secret never travels. HMAC(`ts`, method, path, body hash) with skew window; reject replay.
- Pairing codes expire (e.g. 10 minutes) and are single-use.
- QR tokens: `kid` + per-organization key (or rotating platform keys). Short TTL (e.g. 24h) with printed QR containing location slug that the app exchanges for a fresh token over TLS.
- Kiosk WebView: treat XSS as device compromise; no admin origin on that origin.

**Affected.**  
`docs/security.md` §2/§4, `docs/multi-tenancy.md` §3.

---

### H7 — A new UPI attempt can start while another is live

**Problem.**  
Failed attempts may create a new `payments` row. Nothing forbids a second `PENDING` while the first QR is still payable.

**Impact.**  
Two dynamic QRs, two captures (feeds C3).

**Recommended correction.**  
One live attempt unique index (see C3). `createPayment` for a new row requires no `CREATED`/`PENDING` sibling. Client retries the **same** `paymentId`.

**Affected.**  
`docs/payment-architecture.md` §11, `docs/database-design.md`, `docs/order-lifecycle.md` §5 step 8.

---

### H8 — Expiry job vs cashier confirm is unspecified

**Problem.**  
Cash TTL and `finalize` can run together. Confirm locks the order; expiry is not required to.

**Impact.**  
Lost update: cashier takes cash, expiry marks `EXPIRED`, or the reverse, with payment `SUCCEEDED` and order expired (C1).

**Recommended correction.**  
Expiry uses `SELECT … FOR UPDATE` on the order (and payment). If a capture/finalize is in progress or payment is `SUCCEEDED`, expiry no-ops. Same lock as finalize.

**Affected.**  
`docs/order-lifecycle.md` §10, `docs/payment-architecture.md` §6.

---

### H9 — Tenant isolation is application-only

**Problem.**  
“Cross-tenant leakage must be impossible” is implemented as Prisma `WHERE` plus a promised `scopedClient`. No PostgreSQL RLS. `inbox_events` is not tenant-owned. One missed query in Reporting or a raw Prisma call leaks.

**Impact.**  
At 20–100 locations this is the first Sev-1. Retrofitting RLS after hundreds of queries is a redesign of the data-access layer.

**Recommended correction.**  
Phase 1 (not later): `SET LOCAL app.organization_id` + RLS on every table that has `organization_id`. Bypass only for a break-glass role. `inbox_events` should store `organization_id` once known, or stay global **only** as a dedupe lock with no payload.

**Affected.**  
`docs/multi-tenancy.md`, `docs/database-design.md` §1, `docs/security.md`, `docs/implementation-roadmap.md` Phase 1.

---

### H10 — Outbox can double-dispatch as soon as a worker process exists

**Problem.**  
Deployment allows `node dist/worker.js` from the same image. Outbox has `processed_at` but no claim protocol (`FOR UPDATE SKIP LOCKED`, `locked_until`).

**Impact.**  
Duplicate WhatsApp, duplicate “wake printer” (print job unique key saves prints; notifications may not if `idempotency_key` is nullable). Two API replicas later make this certain.

**Recommended correction.**  
Specify outbox claim columns and SKIP LOCKED **now**, even for one process. Notification `idempotency_key` NOT NULL.

**Affected.**  
`docs/database-design.md` §4.32–4.33, `docs/adr/0004-transactional-outbox.md`, `docs/deployment-architecture.md`.

---

### H11 — Staff login is not tenant-safe

**Problem.**  
Users are unique on `(organization_id, email)`. Auth is “email + password” with no org slug. Same email in two orgs is allowed and then ambiguous.

**Impact.**  
Wrong-tenant session or forced global-unique email (conflicts with the schema).

**Recommended correction.**  
Login requires `organizationSlug + email + password`, **or** platform-unique email (change the unique). Document one. Prefer slug for true multi-tenant SaaS.

**Affected.**  
`docs/security.md` §2, `docs/database-design.md` §4.5.

---

### H12 — Webhook event IDs are assumed

**Problem.**  
Inbox uniqueness is `provider_event_id`. Several PSP payloads repeat or omit stable event ids and only guarantee payment id + status.

**Impact.**  
Either every retry is a new inbox row (duplicate finalize pressure) or all events collapse to one id and a later `FAILED` after `SUCCEEDED` is dropped.

**Recommended correction.**  
Adapter must return a **deterministic** `eventId`: provider’s id if present, else `sha256(provider|paymentId|status|amountPaise|eventType)`. Status transitions still run finalize, which is idempotent. Do not 200-and-ignore a `SUCCEEDED` because an earlier `PENDING` event id collided.

**Affected.**  
`docs/payment-architecture.md` §3/§5, `docs/adr/0005-payment-provider-port.md`.

---

### H13 — Location authorization walk is incomplete

**Problem.**  
Roles have `ORGANIZATION | RESTAURANT | LOCATION` scope. No algorithm states that a restaurant manager may access child locations only, not sibling brands.

**Impact.**  
Sri Sai Tiffins manager reads ABC Biryani Gachibowli orders inside the same org — cross-**restaurant** leakage, which the brief asked to prevent.

**Recommended correction.**  
Pure function `canAccessLocation(userRoles, location) → bool` with tests: org role yes; restaurant role iff `location.restaurant_id` matches; location role iff id matches. Use it on every staff request after resolving location from session, never from an arbitrary body id.

**Affected.**  
`docs/security.md` §3, `docs/multi-tenancy.md` §4, `docs/testing-strategy.md`.

---

## MEDIUM issues

### M1 — NotificationProvider is a slogan

No interface (create/send/idempotency/result). WhatsApp vs SMS will be hard-coded in Ordering.

**Correction.** Specify a port symmetric to payments: `enqueue(template, destination, idempotencyKey)` only; sending is a worker. Skip if no phone.

**Affected.** `docs/architecture.md`, a short `docs` subsection or ADR.

### M2 — Paise rounding / GST breakup unspecified

Inclusive tax on a 3-item cart will be implemented three ways. Need: compute line taxable, round half-up to paise per line, total = sum(lines). Never format with `number`.

**Affected.** `docs/domain-model.md` §7, `docs/database-design.md`.

### M3 — Two idempotency stores

`orders.idempotency_key` and `idempotency_keys`. Pick one HTTP-level store (`idempotency_keys`) plus natural uniques on orders/payments. Document that `orders.idempotency_key` is optional denormalization or remove it.

**Affected.** `docs/database-design.md` §4.20, §4.35.

### M4 — Missing indexes

Add: `order_items(order_id)`, `order_item_modifiers(order_item_id)`, `categories(menu_id, sort_order)`, `printers(location_id, role)`, `tokens(location_id, period_key)` already unique, board query needs `orders(location_id, status) WHERE status IN ('READY','COMPLETED')` (partial). `users(email)` if login is global.

**Affected.** `docs/database-design.md`.

### M5 — `refunds` unique uses `provider` but the table has no `provider` column

**Affected.** `docs/database-design.md` §4.26.

### M6 — Correlation IDs stop at logs

Add `correlation_id` (or `request_id`) on `orders`, `payments`, `outbox_events`, `print_jobs`, `kitchen_tasks` insert batch. Webhook generates one and threads it through finalize.

**Affected.** `docs/database-design.md`, `docs/deployment-architecture.md` §7.

### M7 — Cash confirm / finalize does not require `audit_logs`

List `Audit.append` in the finalize and cash-confirm transaction. Price/availability already listed.

**Affected.** `docs/order-lifecycle.md` §6, `docs/security.md` §11.

### M8 — `UpiAction.CHECKOUT.checkoutPayload: unknown`

Forces Razorpay.js options into the kiosk. Restrict to `{ type, credentialRef, sessionId }` or QR/intent only in V1.

**Affected.** `docs/payment-architecture.md` §3.

### M9 — `packages/database` vs ADR 0010

Database design still offers `packages/database`. ADR 0010 says Prisma lives in `apps/api`.

**Correction.** Prisma in `apps/api`. No extra package.

**Affected.** `docs/database-design.md` §7.

### M10 — Customer Display is both a module and not a module

Architecture mermaid includes `Display`; the catalog says it is not a module.

**Correction.** Remove it from the module box.

**Affected.** `docs/architecture.md`.

### M11 — RBAC tables are heavier than V1 needs

Acceptable if Phase 1 ships **system roles only** (OWNER, MANAGER, CASHIER, KITCHEN) with a static permission map in code, tables later.

**Affected.** `docs/implementation-roadmap.md` Phase 1.

### M12 — Config split

Capabilities JSONB plus columns plus a floating `upiProvider`. Put `upiProviderAccountId` on `location_settings` (FK to `provider_accounts`).

**Affected.** `docs/database-design.md` §4.4, ADR 0011.

### M13 — `kitchen_tasks.version` is specified in prose, absent in the table

**Affected.** `docs/database-design.md` §4.29, `docs/kitchen-architecture.md` §7.

### M14 — Print insert in the confirm transaction

A failed `print_jobs` insert rolls back token+payment. The product rule says printer failure must not un-confirm. A row insert failing is rare; the wording still conflicts.

**Correction.** Print insert in the same txn is allowed (it is not “printer offline”). Printer **I/O** stays after commit. If print insert fails, finalize retries as a whole (idempotent). Do not call adapters in the txn.

**Affected.** `docs/order-lifecycle.md` §8, `docs/printing-architecture.md` §7.

### M15 — No retention story for 100 locations

Not a V1 block. Record: partition `orders` / `audit_logs` / `outbox` by time when rows hurt. Do not shard by location in V1.

**Affected.** `docs/deployment-architecture.md`.

---

## LOW issues

| ID | Note |
|---|---|
| L1 | UUID v7 “preferred” vs v4 “OK” — pick v4 in V1 if the generator is simpler. |
| L2 | Six app names are fine as deployables; do not scaffold all in Phase 1. |
| L3 | `EXPIRED` vs `CANCELLED` overlap is OK if reports need it. |
| L4 | Drop `DeviceHeartbeatReceived` from the event list. |
| L5 | Prisma lock-in is acceptable; do not add a repository port over Prisma. |
| L6 | `payment_events.provider_event_id` unique “or use inbox” — use inbox only. |
| L7 | Architecture mermaid `Payment --> PSP` from the domain box looks like domain→SDK; keep adapters outside the module box. |

---

## Overengineering vs underbuilding

**Do not remove:** outbox, inbox, token sequences, capability object, org/restaurant/location, print jobs.

**Do not add in remediation:** Kafka, Redis (except later WS pub/sub), microservices, event sourcing, brand master menu, offline token ranges.

**Must add (small, late-binding):** `provider_accounts`, finalize orchestrator, RLS, a few unique indexes, order access token, outbox claim, NotificationProvider sketch, `CANCELLED` task status.

That is remediation of holes, not a new architecture.

---

## Required remediation (documentation only)

A follow-up **documentation remediation** pass should patch the affected files listed above. Until that pass:

- Treat this document as **overriding** contradictory finalize / webhook / READY / isolation text.
- Do not implement Phase 1 against the unpatched confirmation algorithm.

`PHASE-0-ARCHITECTURE-REVIEW.md` is updated in this same change set to point here and to list the binding corrections. Other architecture files are **not** silently rewritten in this review pass.

---

## Recommendation

PHASE 0 STATUS: REQUIRES REMEDIATION
