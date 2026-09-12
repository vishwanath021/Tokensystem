# PHASE 8 — FINAL CERTIFICATION

Executed 2026-09-12 (this run, 22:10–22:12 UTC) against the local development/test stack only. No production host. No Razorpay LIVE. No Phase 9 work. No application code changes in this execution.

## Decision

**PILOT CERTIFICATION: PASS**

All launch-blocking items were actually executed in this environment and passed. Load 20 and load 50 completed with zero business-invariant failures. The tracked `deepmerge-ts` HIGH remains the same documented non-request-path exposure.

## Certification matrix

| Category | Status | Evidence |
| Core regression | PASS | Root `pnpm test`: API **47 files / 293 tests** + admin **1 file / 2 tests** = **48 files / 295 tests**, all passed (started 17:10:20 local). Not the old 280/280 baseline. |
| E2E | PASS | `pnpm e2e`: **5 passed, 0 failed, 0 skipped**. All critical proofs ran (kiosk place, browser callback shows no token / CONFIRMED shows token, Start New Order, KDS reconnect, token-display reconnect). |
| Load 20 | PASS | `pnpm load:test:20` ORDER_FLOW MOCK_UPI in-process, `NODE_ENV=development`. 20/20 success, `invariantFailures: []`. |
| Load 50 | PASS | `pnpm load:test:50` ORDER_FLOW MOCK_UPI in-process. 50/50 success, `invariantFailures: []`. No duplicate order numbers/tokens, no multiple SUCCEEDED, no duplicate kitchen provisioning, no premature READY, no duplicate OrderReady. |
| Backup | PASS | `REQUIRE_BACKUP_RESTORE_DRILL=true pnpm backup:restore:drill`: `backup created: true (7641810 bytes)` via custom-format `pg_dump`. Source database `tokensystem` was not overwritten. |
| Restore | PASS | Restored into `tokensystem_restore_1789251089755_79757`, schema/migrations/counts/integrity/RLS verified, temporary DB dropped. No leftover `tokensystem_restore_*` databases. |
| Integrity | PASS | `pnpm integrity:check` read-only, `ok: true`, all finding counts 0. Re-checked after load 20/50: still `ok: true`. |
| Secret scan | PASS | `pnpm --filter @tokensystem/api secret:scan`: no committed secret-shaped values found. |
| Production config | PASS | Safe dummy env: `production config: ok`. Dangerous flags rejected (see below). Razorpay TEST/LIVE mix still rejected. |
| Dependency audit | ACCEPTED RISK | `pnpm audit --prod`: 1 HIGH, `deepmerge-ts` GHSA-ggr8-5vv4-36mx via Prisma 6.19.3. Matches `docs/security/dependency-risk-register.md`. No new CRITICAL/HIGH. |
| Tenant isolation | PASS | Passing suite: `tenancy-rls.test.ts`, `menu-isolation.test.ts`, `phase6-security-rls.test.ts`, `authorization.test.ts`, `create-location-auth.test.ts`, `ordering.test.ts` (order-access isolation), `phase8-reporting.test.ts` (cashier/sibling report deny). |
| Payment authority | PASS | Passing suite: webhook/reconciliation finalize once (`phase4-payments`, `phase4-remediation`, `phase7-razorpay`, `phase7-concurrency`); browser callback is UX only (`phase7-checkout-ui.test.ts`); cash unpaid until cashier (`phase4-payments`, `phase8-e2e-flows`). |
| Kitchen authority | PASS | Passing suite: no provision for unpaid/mismatch (`phase5-kitchen`); token then READY only after required tasks (`phase8-e2e-flows`, `phase5-kitchen`, `phase5-concurrency`). |
| Printer failure isolation | PASS | `phase6-printing.test.ts`: “printer offline does not roll back payment, token, or kitchen”. |
| Notification failure isolation | PASS | `phase6-notifications.test.ts`: “provider failure does not change READY”. |

## Environment

| Tool | Version / result |
|---|---|
| pnpm | 9.15.9 |
| node | v24.16.0 |
| tsx (via `@tokensystem/api`) | v4.23.13 |
| vitest (via `@tokensystem/api`) | 3.2.7 |
| Prisma Client | generated v6.19.3 (`pnpm --filter @tokensystem/api exec prisma generate`). Schema not changed. |
| Lockfile | preserved; workspace dependencies already restored from the prior install repair |
| Local PostgreSQL | Docker `infra-postgres-1` (`postgres:16-alpine`), host `localhost:5433` → container 5432. Database `tokensystem`. Unrelated `dairy-platform-postgres` on 5432 was not used. |
| Migrations | `pnpm db:migrate`: **16** migration files, **no pending**. Superuser `_prisma_migrations` shows current migrations applied (one historical unfinished duplicate row for `20260912030000_phase3_remediation` plus the successful apply). |
| PostgreSQL clients | Host has no Homebrew `pg_*`. Certification used session-only wrappers in `/tmp/ts-pg-bin` that exec `pg_dump` / `pg_restore` / `psql` inside `infra-postgres-1` (client **16.14**), rewriting `localhost:5433` → in-container `127.0.0.1:5432`. Not application code. Not committed. Drill was not faked. |

## Core regression

Command: `pnpm test` from repo root.

| Suite | Test files | Tests | Result |
|---|---|---|---|
| `@tokensystem/api` vitest | 47 | 293 | all passed |
| `@tokensystem/admin` vitest | 1 | 2 | all passed |
| **Total** | **48** | **295** | **PASS** |

API duration 52.27s. Pre-remediation baseline 280/280 is **not** reused as current evidence.

## E2E

```
pnpm --filter @tokensystem/e2e exec playwright install --with-deps chromium
pnpm e2e
```

Result:

| | Count |
|---|---|
| passed | 5 |
| failed | 0 |
| skipped | 0 |

Critical proofs (all executed, none skipped):

- kiosk menu / cart / place
- browser Razorpay success callback alone shows **no** token; server `CONFIRMED` shows token
- Start New Order clears previous customer state
- KDS reconnect/refetch indication
- token display reconnect/refetch indication

## Load results — 20 customers

Command: `pnpm load:test:20`  
Scenario: `ORDER_FLOW`  
Provider: `MOCK_UPI` only  
Target: in-process local test app (`NODE_ENV=development`)

| Metric | Actual |
|---|---|
| concurrency | 20 |
| durationMs | 629 |
| operations | 20 |
| successes | 20 |
| failures | 0 |
| p50 (ms) | 587 |
| p95 (ms) | 625 |
| p99 (ms) | 629 |
| throughput (ops/s) | 31.79650238473768 |
| invariantFailures | [] |
| ok | true |

## Load results — 50 customers

Command: `pnpm load:test:50`  
Scenario: `ORDER_FLOW`  
Provider: `MOCK_UPI` only  
Target: in-process local test app (`NODE_ENV=development`)

| Metric | Actual |
|---|---|
| concurrency | 50 |
| durationMs | 1377 |
| operations | 50 |
| successes | 50 |
| failures | 0 |
| p50 (ms) | 1321 |
| p95 (ms) | 1375 |
| p99 (ms) | 1377 |
| throughput (ops/s) | 36.31082062454612 |
| invariantFailures | [] |
| ok | true |

Load invariants checked by the harness: unique order numbers, unique tokens per location/business date, exactly one `SUCCEEDED` payment, one kitchen provisioning, all required tasks completed before READY, exactly one logical `OrderReady`, generation-1 receipt/notification idempotent.

Latency is local-hardware in-process time, not a production SLA. Requests did not fail.

## Backup / restore evidence

Command: `REQUIRE_BACKUP_RESTORE_DRILL=true pnpm backup:restore:drill`

| Check | Result |
|---|---|
| backup command | `backup created: true (7641810 bytes)` |
| restore DB name | `tokensystem_restore_1789251089755_79757` (not `tokensystem`) |
| restore result | `restore completed: true` |
| migration verification | `migration state verified: true` |
| business-record verification | `record counts verified: true` |
| integrity verification | `integrity verified: true` |
| RLS verification | `RLS verified: true` |
| temporary DB cleanup | `temporary DB removed: true`; post-check showed no leftover `tokensystem_restore_*` databases |
| source DB | still `tokensystem`; not overwritten |

Passwords omitted.

## Integrity

`pnpm integrity:check` is read-only. No auto-repair.

All invariant types count 0, including after load 20/50:

- MULTIPLE_SUCCEEDED_PAYMENTS
- MULTIPLE_TOKENS
- PAID_STATUS_WITHOUT_SUCCEEDED_PAYMENT
- PROVISION_WITHOUT_TOKEN
- READY_WITHOUT_REQUIRED_TASKS
- PRINTED_WITHOUT_PRINTED_AT
- SENT_WITHOUT_SENT_AT
- MISMATCH_CAUSED_PAID_TRANSITION
- DUPLICATE_CREATED_SECOND_TOKEN

## Secret scan

`pnpm --filter @tokensystem/api secret:scan`

`secret scan: no committed secret-shaped values found`

No secret values are recorded here.

## Production config validation

Safe dummy environment (not real provider credentials): unique non-default `SESSION_SECRET`, non-default device KEK, `COOKIE_SECURE=true`, `ADMIN_ORIGINS=https://admin.cert.example`, `PUBLIC_BASE_URL=https://api.cert.example`, `MOCK_PAYMENT_TEST_ENDPOINTS=false`, `ALLOW_HTTP_PUBLIC_BASE_URL=false`.

Result: `production config: ok`

Dangerous / default configuration was then run and **rejected**:

- `DEFAULT_SESSION_SECRET`
- `DEFAULT_DEVICE_KEK`
- `INSECURE_COOKIE`
- `MISSING_ADMIN_ORIGINS`
- `MOCK_PAYMENT_ENABLED`
- `INSECURE_PUBLIC_BASE_URL`

Razorpay TEST/LIVE safety (`assertRazorpayEnvironmentMatch`):

- LIVE account + `rzp_test_*` → rejected
- TEST account + `rzp_live_*` → rejected
- TEST account + `rzp_test_*` → accepted

No business data mutated by validation.

## Dependency audit

`pnpm audit --prod` exit 1, **1 HIGH**, no CRITICAL, no additional HIGH.

| Field | Actual |
|---|---|
| Package | `deepmerge-ts` 7.1.5 |
| Advisory | GHSA-ggr8-5vv4-36mx |
| Path | `@prisma/client@6.19.3` → `prisma@6.19.3` → `@prisma/config@6.19.3` → `deepmerge-ts` |
| Register | `docs/security/dependency-risk-register.md` (CVE-2026-40345, Prisma transitive, non-HTTP path) |

No Prisma major-upgrade performed.

## Failure isolation (from the passing suite)

- Printer failure does not alter order/payment/kitchen — `phase6-printing.test.ts`
- Notification failure does not alter READY — `phase6-notifications.test.ts`
- Failed / unpaid payment creates no kitchen work — `phase5-kitchen.test.ts`, `phase8-e2e-flows.test.ts`
- Cash remains unpaid until cashier confirmation — `phase4-payments.test.ts`, `phase8-e2e-flows.test.ts`
- Browser payment callback cannot mark paid — `phase7-checkout-ui.test.ts`
- Webhook / reconciliation remain authoritative — `phase4-payments.test.ts`, `phase4-remediation.test.ts`, `phase7-razorpay.test.ts`, `phase7-concurrency.test.ts`

## Tenant / security (from the passing suite)

- Cross-org / cross-location isolation and RLS — `tenancy-rls.test.ts`, `menu-isolation.test.ts`, `phase6-security-rls.test.ts`, `phase3-remediation.test.ts`
- Staff permissions — `authorization.test.ts`, `create-location-auth.test.ts`
- CSRF — `phase8-security.test.ts`, `menu-remediation.test.ts`
- CORS — `phase8-security.test.ts` (unknown origin rejected)
- Device HMAC — `devices.test.ts`, `phase5-remediation.test.ts`
- WS ticket one-time use — `phase5-remediation.test.ts` (expired/reuse rejected)
- Order-access isolation — `ordering.test.ts`
- Webhook signature — `phase4-payments.test.ts`, `phase7-razorpay.test.ts`
- Secret redaction / PII masking — `phase8-security.test.ts`, `phase6-notifications.test.ts`, `phase7-remediation.test.ts`
- Report authorization — `phase8-reporting.test.ts`

## Final self-check

Did **not**:

- fabricate command results
- reuse 280/280 as current evidence
- reuse the previous run’s dump size / restore DB name / load latencies
- call skipped E2E tests PASS
- run against production
- use live Razorpay
- modify business state manually
- weaken or remove tests
- start Phase 9 or new product development
- hide the `deepmerge-ts` HIGH
- change application code in this execution

STOP after this report.
