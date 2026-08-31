# PHASE 0 — Remediation Report

**Date:** 2026-08-30  
**Scope:** Documentation-only. No application code, no `apps/`, no Prisma schema, no migrations, no Phase 1.

---

## 1. Executive summary

The self-review’s CRITICAL and HIGH findings are now written into the **source** architecture documents. `PHASE-0-ARCHITECTURE-REVIEW.md` §31 is historical and no longer an override.

There is one paid-order writer: `PaymentFinalizationService.finalizeCapturedPayment`. UPI webhooks, reconciliation, and cash confirm converge there. Domain modules do not import each other for that flow. Kitchen tasks are created only in that transaction. Isolation adds PostgreSQL RLS. Customers use `orderAccessToken`, not “latest order on this tablet.”

---

## 2–4. Issues and exact corrections

### C1 — Late capture after expiry

**Correction.** `finalizeCapturedPayment` matrix: `AWAITING_PAYMENT` confirms; `EXPIRED` / never-confirmed `CANCELLED` reopen; already `CONFIRMED+` no-ops; paid-then-cancelled does not recook. Audit `UNEXPIRE_ON_CAPTURE` / `UNCANCEL_ON_CAPTURE`. Reconciliation required for leftover `SUCCEEDED` without `CONFIRMED+`.

**Docs:** `docs/payment-architecture.md` §8–9, `docs/order-lifecycle.md` §2–3, §6.

### C2 — Webhook acknowledgement

**Correction.** Verify → resolve `provider_accounts` → deterministic event → **one transaction** (inbox + lock order then payments + finalize) → commit → **200**. Unique inbox without finalized state → **5xx**. Crash-before-commit retries; crash-after-commit 200s. Reconciliation worker is mandatory.

**Docs:** `docs/payment-architecture.md` §5–8.

### C3 — One successful payment / one live attempt

**Correction.** Partial unique indexes documented. `SUCCEEDED_DUPLICATE` + `DOUBLE_CAPTURE_DETECTED` + required refund. New client attempt only after `FAILED`/`CANCELLED`, and never after a winning `SUCCEEDED`.

**Docs:** `docs/database-design.md` §4.24, §5; `docs/payment-architecture.md` §2, §11.

### H1 — Orchestrator

**Correction.** `CheckoutService` + `PaymentFinalizationService`. Dependency diagram: no Ordering ↔ Payment cycle. ADR 0013.

**Docs:** `docs/architecture.md` §1, §4–6; ADR 0013.

### H2 — One kitchen writer

**Correction.** `Kitchen.createRequiredTasks` only from finalize. Outbox notify-only. Unique `(order_id, kitchen_station_id)`.

**Docs:** `docs/kitchen-architecture.md` §2, §4, §8; `docs/architecture.md`.

### H3 — False READY

**Correction.** Default `MAIN`; finalize fails if `required_task_count < 1`. Task `CANCELLED` ≠ `COMPLETED`. READY requires `count(R) >= 1` and all required fulfilled. Required cancel → order `CANCELLED`, not READY.

**Docs:** `docs/kitchen-architecture.md` §5–6.

### H4 — Provider accounts

**Correction.** Table `provider_accounts` (`public_id`, `secret_ref`, org/location). Webhook URL uses `public_id`. Org match after verify. Location `provider_account_id`. ADR 0014.

**Docs:** `docs/database-design.md` §4.4a; `docs/payment-architecture.md` §4.

### H5 — Order access token

**Correction.** `order_access_tokens`; issued at place; bound, TTL, hashed. Removed `GET /devices/me/latest-order`. Cashier search privileged. `ordering_session_id` on orders.

**Docs:** `docs/order-lifecycle.md` §9; `docs/security.md` §5; `docs/database-design.md` §4.35a.

### H6 — Device and QR auth

**Correction.** HMAC (`ts`, method, path, body hash), 60s skew, replay cache, single-use pairing TTL, revoke/rotate. QR `kid` + per-org/rotating keys; short-lived exchanged capability. ADR 0015.

**Docs:** `docs/security.md` §4–5.

### H7 — One live UPI

**Correction.** Partial unique on `CREATED`/`PENDING`. Client retries same `paymentId`. Concurrent inserts lose on unique index.

**Docs:** `docs/payment-architecture.md` §11.

### H8 — Expiry vs finalize

**Correction.** Both use `SELECT order FOR UPDATE` then `SELECT payments FOR UPDATE`. Documented deadlock-safe order. Expiry no-ops if finalize won.

**Docs:** `docs/order-lifecycle.md` §7.

### H9 — RLS

**Correction.** Org-level `FORCE ROW LEVEL SECURITY` + `SET LOCAL app.organization_id`. App `WHERE` remains. Location isolation via `canAccessLocation`. Phase 1 ships RLS. ADR 0017.

**Docs:** `docs/database-design.md` §5a; `docs/multi-tenancy.md`.

### H10 — Outbox claim

**Correction.** `claimed_at`, `claim_until`, `claimed_by`, `last_error`, `SKIP LOCKED`. Notification `idempotency_key` NOT NULL.

**Docs:** `docs/database-design.md` §4.32–4.33; `docs/deployment-architecture.md`.

### H11 — Staff login

**Correction.** Chosen model: `organizationSlug + email + password`. ADR 0016.

**Docs:** `docs/security.md` §2.

### H12 — Deterministic event id

**Correction.** `NormalizedPaymentEvent.eventId`: provider id or `sha256(provider|paymentId|status|amount|eventType)`. PENDING vs SUCCEEDED do not collapse.

**Docs:** `docs/payment-architecture.md` §3, §5.

### H13 — canAccessLocation

**Correction.** Org / restaurant / location walk; no sibling brand. Tests listed.

**Docs:** `docs/security.md` §3; `docs/testing-strategy.md`.

### Medium issues

| ID | Correction |
|---|---|
| M1 | `NotificationProvider` port in `docs/architecture.md` |
| M2 | Half-up paise per line; totals = sums (`database-design` §5b, `domain-model`) |
| M3 | HTTP idempotency only on `idempotency_keys`; removed order-level client key unique |
| M4 | Indexes: order_items, modifiers, categories, printers, token-board partial |
| M5 | `refunds.provider` column + unique |
| M6 | `correlation_id` on order, payment, tasks, print_jobs, outbox, notifications |
| M7 | Audit listed inside finalize transaction |
| M8 | `UpiAction.CHECKOUT` is `publicCredentialRef` + `sessionId` only |
| M9 | Prisma in `apps/api` only |
| M10 | Customer Display removed as a domain module |
| M11 | V1 static system roles |
| M12 | `provider_account_id` on `location_settings` |
| M13 | `kitchen_tasks.version` |
| M14 | Print **insert** in txn vs print **I/O** after commit |
| M15 | Retention noted as deferred (`deployment-architecture` §10) |

---

## 5–6. Source documents changed

See §19.

---

## 7. Final payment finalization model

`PaymentFinalizationService.finalizeCapturedPayment(paymentId)` is the only writer that turns a verified capture into a cookable order. Callers: webhook adapter, `PaymentReconciliationWorker`, cashier `confirmCash`.

Transaction: RLS `SET LOCAL` → inbox (webhooks) → lock **order then payments** → mark winning `SUCCEEDED` or `SUCCEEDED_DUPLICATE` → confirm/reopen order → token → `Kitchen.createRequiredTasks` → enqueue print rows → outbox → audit → commit → then 200 / async I/O.

---

## 8. Final token concurrency model

Unchanged core: `token_sequences` upsert row lock + unique `(location_id, period_key, token_number)` + unique `order_id`. Allocation only inside finalize (including late capture).

---

## 9. Final kitchen task model

Single writer `createRequiredTasks`. Default `MAIN`. Unique per station. Distinct `CANCELLED`. READY iff `count(required) >= 1` and all required fulfilled. Outbox does not insert tasks.

---

## 10. Final tenant isolation model

`organization_id` + RLS + app `WHERE`. Location via `canAccessLocation` (no location RLS). Webhooks: opaque account id + org match.

---

## 11. Final device / customer access model

Device HMAC, pairing TTL, revoke. QR `kid` + short-lived location capability. Per-order `orderAccessToken`. No device latest-order. Cashier search is staff-only.

---

## 12. Final provider account model

`provider_accounts` with `secret_ref` and `public_id`. Location override vs org default. Adapter selected from the account, not a loose provider string.

---

## 13. Final outbox model

Write in business txn. Claim `FOR UPDATE SKIP LOCKED` + `claim_until`. At-least-once. Handlers idempotent. Feeds realtime, notifications, print I/O, reporting — **not** kitchen task inserts.

---

## 14. Database invariant summary

See [docs/database-design.md](./docs/database-design.md) §5: one token/order, unique token/period, one `SUCCEEDED`, one live attempt, unique provider payment id, unique inbox event, unique print intent, unique kitchen task, HTTP idempotency, provider account identity.

---

## 15. Test additions

[docs/testing-strategy.md](./docs/testing-strategy.md) §3 “Remediation set”: late capture, concurrent webhook, crash before/after commit, double capture, simultaneous attempts, kiosk refresh, next customer, mobile IDOR, cashier vs expiry, no routing, all-optional stations, required cancel, print insert fail, two outbox workers, RLS, sibling restaurant, replay, revoked device, wrong/unknown provider account.

---

## 16. Contradictions removed

- Payment asserts `SUCCEEDED` before the same txn writes it.
- Outbox → Kitchen task insert vs finalize insert.
- Vacuous READY on empty `R`.
- `GET /devices/me/latest-order` as recovery.
- Raw device secret as an allowed V1 option.
- `packages/database` vs ADR 0010.
- Customer Display as a module.
- Loose `upiProvider` vs accounts.
- Print I/O vs print row insert blamed interchangeably.
- Dual HTTP idempotency stores.
- §31 as live override of source docs.

---

## 17. Remaining LOW / non-blocking

- UUID v7 vs v4 still optional.
- Six named frontends still not scaffolded (correct).
- RLS bootstrap for `public_id` lookup needs a careful Phase 1 implementation (security definer or SET LOCAL after a constrained lookup) — specified but easy to get wrong.
- Application (not DB) forbids a new `PENDING` after `SUCCEEDED`; worth a trigger later if abused.
- Platform-admin realm is sketched, not fully designed.

---

## 18. Remaining open product questions

PSP choice, always-print vs button, kitchen auto-accept, uncollected READY timeout, `placeAndTakeCash` day-one, brand menu templates, printer-agent app vs cashier agent, GST legal invoice vs simple receipt.

Staff login model is **closed** (slug + email).

---

## 19. Exact files modified or added

**Updated:**  
`README.md`, `PHASE-0-ARCHITECTURE-REVIEW.md`, `docs/README.md`, `docs/architecture.md`, `docs/domain-model.md`, `docs/database-design.md`, `docs/order-lifecycle.md`, `docs/payment-architecture.md`, `docs/token-design.md`, `docs/kitchen-architecture.md`, `docs/printing-architecture.md`, `docs/realtime-architecture.md`, `docs/multi-tenancy.md`, `docs/security.md`, `docs/testing-strategy.md`, `docs/deployment-architecture.md`, `docs/implementation-roadmap.md`, `docs/adr/README.md`, `docs/adr/0004-transactional-outbox.md`, `docs/adr/0005-payment-provider-port.md`, `docs/adr/0011-location-capabilities.md`

**Added:**  
`docs/adr/0013-checkout-finalization-orchestrator.md`, `docs/adr/0014-provider-accounts.md`, `docs/adr/0015-device-and-qr-auth.md`, `docs/adr/0016-staff-login-org-slug.md`, `docs/adr/0017-postgres-rls.md`, `PHASE-0-REMEDIATION-REPORT.md`, `PHASE-0-REMEDIATION-VALIDATION.md`

Unchanged and still valid: `docs/product-requirements.md`, `docs/offline-strategy.md`, ADRs 0001–0003, 0006–0010, 0012. Offline UPI/static QR rules were already correct.

---

## 20. Implementation statement

**No application functionality was implemented.** No `apps/` tree, no Prisma schema file, no migrations, no SDKs, no UI. TypeScript and SQL in docs remain non-executable sketches marked as documentation examples.

Do not begin Phase 1 until external review.
