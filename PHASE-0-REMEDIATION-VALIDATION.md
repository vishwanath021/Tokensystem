# PHASE 0 — Remediation Validation

**Reviewer posture:** Second independent pass. Remediation is **not** assumed correct.  
**Date:** 2026-08-30  
**Method:** Re-read patched source documents and score C1–C3 / H1–H13 against the self-review requirements. Search for leftover contradictions and new defects introduced by the rewrite.

---

## Verdict

The source documents now contain a single finalize path, webhook ack rules, database uniques, orchestrator, kitchen writer, READY guards, provider accounts, order access tokens, HMAC/QR, lock order, RLS, outbox claim, org-slug login, deterministic event ids, and `canAccessLocation`.

Leftover risk is implementation hazard (RLS bootstrap, a trigger not specified for “no PENDING after SUCCEEDED”), not a missing product rule.

**PHASE 0 REMEDIATION STATUS: READY FOR EXTERNAL REVIEW**

Do not begin Phase 1 until that external review.

---

## C1–C3

### C1 Late capture — **PASS**

**Evidence.** `docs/payment-architecture.md` §9 table: `EXPIRED` and never-confirmed `CANCELLED` reopen; `confirmed_at` used in `docs/order-lifecycle.md` §2 to block recook after paid cancel. Token + `createRequiredTasks` + audit names are in `docs/order-lifecycle.md` §6. Reconciliation also selects `SUCCEEDED` without `CONFIRMED+` (`payment-architecture.md` §8). Tests in `docs/testing-strategy.md` (“Payment succeeds after order EXPIRED”).

### C2 Webhook ack — **PASS**

**Evidence.** `docs/payment-architecture.md` §7: inbox in the same transaction; 200 only after commit or verified finalized state; unique violation without finalize → 5xx; explicit table for in-flight, after success, after rollback, crash before/after commit. Reconciliation is “Not optional ops.” FAILED events are handled without confirm (same §7 addendum).

### C3 One success / one live attempt — **PASS**

**Evidence.** Documented partial unique SQL in `docs/payment-architecture.md` §11 and `docs/database-design.md` §4.24 / §5. `SUCCEEDED_DUPLICATE` + `DOUBLE_CAPTURE_DETECTED` + refund required. New attempt forbidden after winner. Tests for second capture and simultaneous attempts.

---

## H1–H13

### H1 Orchestrator — **PASS**

**Evidence.** `docs/architecture.md` §4–6: `CheckoutService` / `PaymentFinalizationService`; forbidden Payment↔Ordering imports; mermaid shows application layer. ADR 0013. Old “Ordering → Payment” cycle is gone from `docs/architecture.md`.

### H2 One kitchen writer — **PASS**

**Evidence.** `docs/kitchen-architecture.md` §2, §4, §8 table “May insert tasks? **No**”. Architecture diagram: outbox → realtime/notify/print I/O, not Kitchen insert. Unique `(order_id, kitchen_station_id)`.

### H3 False READY — **PASS**

**Evidence.** `docs/kitchen-architecture.md` §3–6: `MAIN`, fail finalize if `count(required) < 1`, `CANCELLED` ≠ `COMPLETED`, READY rule, required cancel → order CANCELLED. Tests for no routing and all-optional stations.

### H4 Provider accounts — **PASS**

**Evidence.** `docs/database-design.md` §4.4a: all required conceptual fields + `public_id` + `secret_ref`. `location_settings.provider_account_id`. Webhook org match in `docs/payment-architecture.md` §4. ADR 0014.

### H5 Order access token — **PASS**

**Evidence.** `docs/order-lifecycle.md` §9; `order_access_tokens` table; `docs/payment-architecture.md` §13 **Removed** latest-order; `docs/security.md` §5; tests for refresh, next customer, other UUID.

### H6 Device / QR — **PASS**

**Evidence.** `docs/security.md` §4: HMAC canonical string, 60s skew, replay, rotation, revoke, 10-minute single-use pair. §5: `kid`, per-org keys, exchanged short-lived capability. ADR 0015. Raw secret is no longer an allowed option.

### H7 One live UPI — **PASS**

**Evidence.** Partial unique + retry-same-id table in `docs/payment-architecture.md` §11. Concurrent insert behavior specified.

### H8 Expiry vs finalize — **PASS**

**Evidence.** `docs/order-lifecycle.md` §7: lock **order then payments** everywhere; expiry conditions; reopen still available if expiry won first. Test “Cashier confirm races expiry.”

### H9 RLS — **PASS**

**Evidence.** `docs/database-design.md` §5a: `SET LOCAL`, `FORCE ROW LEVEL SECURITY`, tenant vs global tables, webhook bootstrap note, break-glass, Phase 1 requirement. `docs/multi-tenancy.md` §2. ADR 0017. Location-level RLS correctly declined.

**Residual (not a fail):** implementers must not skip the `public_id` bootstrap path or RLS will block webhook account lookup. Called out as LOW in the remediation report.

### H10 Outbox claim — **PASS**

**Evidence.** `docs/database-design.md` §4.33 claim columns + `SKIP LOCKED` SQL. Notification key NOT NULL. Deployment allows multiple workers. Test “two outbox workers.”

### H11 Staff login — **PASS**

**Evidence.** `docs/security.md` §2: slug + email + password; forgot-password; no session org-switch; platform admin separate. ADR 0016. Open question closed.

### H12 Deterministic eventId — **PASS**

**Evidence.** `docs/payment-architecture.md` §5: provider id or hash including **status** so PENDING and SUCCEEDED do not collapse. `NormalizedPaymentEvent` in §3.

### H13 Location authz — **PASS**

**Evidence.** `docs/security.md` §3 algorithm steps 1–5; sibling brand denied; location from credential/resource. Tests for sibling restaurant.

---

## New issues introduced by remediation?

| Finding | Severity | Notes |
|---|---|---|
| Webhook must **read** payment by `provider_payment_id` before locking the order. Implied, not a numbered step. | **LOW** | Add a one-line “lookup then lock order then re-read under lock” in Phase 1 impl notes. Not a redesign. |
| No DB trigger forbidding `PENDING` insert when a `SUCCEEDED` row exists. | **LOW** | Application + tests cover it. Trigger optional later. |
| `inbox_events.organization_id` is NOT NULL while insert is in the finalize txn after account resolve — consistent if implementers SET LOCAL first. | **LOW** | Same bootstrap caution as H9. |
| `SUCCEEDED_DUPLICATE` 200 condition in §7 mentions “or SUCCEEDED_DUPLICATE recorded” plus CONFIRMED+ — correct, slightly dense. | **LOW** | Readable enough to implement. |

No new **CRITICAL** or **HIGH** architecture defects found that would force a remodel.

---

## Contradiction scan

| Old contradiction | Still present? |
|---|---|
| Ordering ↔ Payment cycle in architecture mermaid | **No** (`docs/architecture.md`) |
| Confirm asserts payment already SUCCEEDED | **No** (`order-lifecycle.md` §6 writes markSucceeded in-txn) |
| Outbox creates kitchen tasks | **No** |
| latest-order recovery | **No** (explicitly removed) |
| `packages/database` | **No** |
| Raw device secret allowed | **No** |
| §31 overrides source docs | **No** (marked historical) |

`PHASE-0-SELF-REVIEW.md` still says REQUIRES REMEDIATION — that is the **historical** review and should stay as-is.

---

## Scoreboard

| ID | Result |
|---|---|
| C1 | PASS |
| C2 | PASS |
| C3 | PASS |
| H1 | PASS |
| H2 | PASS |
| H3 | PASS |
| H4 | PASS |
| H5 | PASS |
| H6 | PASS |
| H7 | PASS |
| H8 | PASS |
| H9 | PASS |
| H10 | PASS |
| H11 | PASS |
| H12 | PASS |
| H13 | PASS |

---

## Confirmation

No application functionality, Prisma schema, migrations, or UI were added in this validation pass.

PHASE 0 REMEDIATION STATUS: READY FOR EXTERNAL REVIEW
