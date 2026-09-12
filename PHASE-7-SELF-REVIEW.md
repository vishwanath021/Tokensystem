# PHASE-7-SELF-REVIEW

Adversarial review of the Phase 7 Razorpay integration as implemented. Findings were **not** auto-fixed after this review. Passing tests were not treated as proof of absence of defects.

Inspected: Razorpay client/adapter, credential loader, payment create TX split, provider-account lookup, kiosk checkout, webhook verify/raw body/inbox, finalization integration, reconciliation, timeouts, logging, RLS, Phase 7 tests.

---

## CRITICAL search (specified list)

| Check | Result |
|---|---|
| Client can mark payment successful | **Not found.** Customer APIs create attempts and poll. Checkout handler does not call a success API. |
| Browser checkout callback directly confirms order | **Not found.** `applyBrowserCheckoutOutcome` is a no-op on paid/token. Kiosk waits for `GET /orders/:id`. |
| Provider secret exposed to client | **Not found** on payment/account JSON. Only key id is returned. |
| Invalid webhook signature accepted | **Not found.** Missing/wrong secret/reserialized body → 401, no inbox. |
| Wrong provider account can process webhook | **Not found** for a mock public id + Razorpay payload (401/404). Inbox and payment lookup are account-scoped. |
| Captured amount mismatch confirms order | **Not found.** Existing finalizer → `CAPTURED_MISMATCH`. |
| AUTHORIZED treated as captured | **Not found.** Maps to `PENDING`; order stays unpaid. |
| Duplicate capture allocates second token | **Not found.** `SUCCEEDED_DUPLICATE` + one token tests. |
| Real PSP bypasses `PaymentFinalizationService` | **Not found.** Adapter never writes order/token/kitchen. |
| Network call held inside DB lock on **create** | **Not found** on create (TX1 / HTTP / TX2). See H1 for reconcile. |
| Lost webhook means payment can never recover | **Not found.** Reconciliation queries Razorpay and calls the same finalizer. |
| Provider error mutates kitchen/READY | **Not found.** |
| Cross-tenant provider/payment access | **Not found** in staff-by-public-id 404 + existing FORCE RLS tests. |

No CRITICAL finding on the specified create/authority list. H1 is the closest operational lock issue.

---

## HIGH

### H1 — Reconciliation holds a tenant transaction across Razorpay HTTP

- **Severity:** HIGH
- **File:** `apps/api/src/modules/payment/reconciliation.ts`, `apps/api/src/infrastructure/payment-sweep.ts`
- **Actual:** `sweepPaymentReconciliation` opens `withTenant` and `reconcilePendingPayments` then `await adapter.getPaymentStatus(...)` (8s timeout) before finalize. Create was split; reconcile was not.
- **Impact:** A slow/hung Razorpay occupies a pooled DB session and holds `SET LOCAL app.organization_id` for the whole batch (up to 50 GETs). Not `FOR UPDATE` through HTTP, but it violates the Phase 7 “do not hold a PostgreSQL transaction open while calling Razorpay” spirit. A worker stall can delay other orgs on that connection.
- **Recommended:** List eligible ids in TX1, commit, query provider, then TX2 persist + `finalizeCapturedPayment`. Catch/timeout per payment as today.

### H2 — Webhook secret can fall back to the Razorpay key secret

- **Severity:** HIGH
- **File:** `apps/api/src/modules/payment/payment-routes.ts`
- **Actual:** `const secretRef = account.webhook_secret_ref \|\| account.secret_ref`. For Razorpay, `secret_ref` is the API key secret. Admin/create require `webhookSecretRef`, but a row with a missing webhook ref still verifies using the key secret.
- **Impact:** If an operator mis-configures refs, a leaked key secret becomes a valid webhook authenticator. Mock compatibility is the reason for the fallback.
- **Recommended:** For `provider === "RAZORPAY"`, require `webhook_secret_ref` and reject the webhook as configuration-invalid if absent. Keep fallback for `MOCK_UPI` only.

### H3 — Create timeout can still produce a second Razorpay order

- **Severity:** HIGH
- **File:** `apps/api/src/modules/payment/razorpay-provider.ts`, `razorpay-client.ts`
- **Actual:** We send `Idempotency-Key = paymentId` and leave the local row `CREATED` on timeout so retry reuses the key. Razorpay’s idempotency window is finite and a timeout can occur before Razorpay records the key.
- **Impact:** Retry may create `order_…` #2 while the customer pays #1 or #2. One-live-attempt still holds locally; money can land on an order id we are no longer returning in CHECKOUT. Reconciliation looks up the id we stored (possibly the second). The first provider order can become an untracked capture (duplicate-capture / refund-required if both pay).
- **Recommended:** Document operator playbook. Optionally persist a “create in flight” marker and query Razorpay by receipt/`paymentId` before a second POST. Do not auto-refund in Phase 7.

### H4 — Credential loader is SECURITY DEFINER and returns secret refs

- **Severity:** HIGH
- **File:** `apps/api/prisma/migrations/20260912170100_phase7_account_lookup/migration.sql`, `apps/api/src/infrastructure/razorpay-credentials.ts`
- **Actual:** `app.lookup_provider_account_by_id` runs `SET row_security = off` and returns `secret_ref` / webhook ref. Required because FORCE RLS hid `findUnique`. Granted to `tokensystem_app` only; PUBLIC revoked.
- **Impact:** Any API code that can guess a UUID can read that org’s secret refs (not raw secrets). Refs are env names, still sensitive. A bug that calls the function without an org check is a cross-tenant ref leak inside the process.
- **Recommended:** Keep DEFINER. Assert caller already resolved the account inside a tenant TX, or add an organization_id argument. Never expose the function over HTTP.

### H5 — Same provider event id under two accounts is not integration-tested

- **Severity:** HIGH
- **File:** `apps/api/test/phase7-razorpay.test.ts`
- **Actual:** Inbox unique is `(provider_account_id, provider_event_id)` in schema. Tests prove same event twice on one account is 2xx duplicate, and a Razorpay body posted to a mock public id is rejected. They do not post the same event id to two **Razorpay** accounts and assert both process independently.
- **Impact:** Regression of account-scoped uniqueness could go unnoticed. Unlikely given existing Phase 4 inbox tests, but the Phase 7 required case is missing.
- **Recommended:** Two TEST Razorpay accounts (second with `locationId` or org B), same `x-razorpay-event-id`, both 2xx non-duplicate.

---

## Specified HIGH search (checklist)

| Check | Result |
|---|---|
| Raw body not used for signature | **Not found.** HMAC over `Buffer` rawBody. |
| Webhook duplicate returns repeated error | **Not found** for processed success (2xx `duplicate: true`). |
| Provider event uniqueness not account-scoped | **Not found** in schema. Test gap is H5. |
| Payment id uniqueness not account-scoped | **Not found.** Existing unique preserved. |
| No one-live-attempt protection | **Not found.** Mock and Razorpay share the index. |
| Create retry creates multiple provider orders | Possible — H3. Locally one live row. |
| Provider timeout marked FAILED incorrectly | **Not found** on create (stays CREATED) or reconcile (stays PENDING). |
| Reconciliation calls alternate finalization | **Not found.** Same `finalizeCapturedPayment`. |
| Secrets logged | Key-named fields redacted. See M3. |
| Test/live credentials mixed | Guarded by `assertRazorpayEnvironmentMatch`. |
| SDK errors returned raw | **Not found.** Mapped domain errors. |
| No HTTP timeout | **Not found.** 8s abort. |
| Webhook body unlimited | **Not found.** 256 KiB + 413/400. |
| RLS/FK weakened | **Not found.** |
| Mock simulate reachable in production | Guard present; unit-tested. |
| Automatic real refund enabled | **Not found.** `refunds` rows only. |

---

## MEDIUM

### M1 — Poor checkout-cancel / script-failure UX still thin

- **Severity:** MEDIUM
- **File:** `apps/kiosk/src/App.tsx`
- **Actual:** Dismiss leaves the live attempt and “Reopen checkout”. Script failure now sets an error. No explicit “choose another method” once UPI is live (one-live-attempt blocks CASH until expiry/fail).
- **Impact:** Customer who closes the modal can wait or reopen; they cannot immediately switch to cash.
- **Recommended:** Copy that cash is blocked until the UPI attempt expires, or staff-cancel the attempt (out of Phase 7).

### M2 — Provider SDK version not pinned

- **Severity:** MEDIUM
- **File:** `apps/api/src/modules/payment/razorpay-client.ts`
- **Actual:** No `razorpay` npm package. REST path `/v1` is a string constant.
- **Impact:** API drift is unpinned. Also no transitive SDK CVEs — acceptable tradeoff, but Razorpay request shape is maintained by us.
- **Recommended:** Pin documented Orders/Payments/webhook behavior in a short adapter comment or contract test against recorded fixtures.

### M3 — Insufficient provider latency metrics; secret redaction is key-name based

- **Severity:** MEDIUM
- **File:** `apps/api/src/modules/payment/razorpay-client.ts`, `apps/api/src/lib/logger.ts`, `apps/api/test/phase7-razorpay.test.ts`
- **Actual:** `started = Date.now()` is discarded (`void started`). Logger redacts keys such as `secret` / `x-razorpay-signature`. A log field named `keySecret` or a raw webhook dump would pass through. The “redacts secrets” test logs `{ secret }` and does not assert sink output.
- **Impact:** No create/webhook latency SLO. Misnamed log fields can leak. The test does not prove redaction.
- **Recommended:** Log `provider, path, status, latencyMs` only. Assert logger output. Do not log request/response bodies.

### M4 — Provider notes include internal UUIDs

- **Severity:** MEDIUM
- **File:** `apps/api/src/modules/payment/razorpay-provider.ts`
- **Actual:** Notes send `paymentId`, `orderId`, `locationId` (internal UUIDs). Not access tokens or PII.
- **Impact:** Razorpay dashboard operators see TokenSystem primary keys. Useful for support; slightly verbose.
- **Recommended:** Prefer `orderNumber` + payment id only if support can work without location UUID.

### M5 — No admin provider health / test connection

- **Severity:** MEDIUM
- **File:** `apps/admin/src/App.tsx`
- **Actual:** UI shows TEST/LIVE, configured/missing, webhook path. No read-only “test connection”.
- **Impact:** Mis-set env refs are discovered only at first customer pay (502 configuration/unavailable).
- **Recommended:** Optional staff-only GET that lists Razorpay orders with count=1 or a credentials-format check; audit it. Not a blocker.

### M6 — Reconciliation batch is a single page of 50

- **Severity:** MEDIUM
- **File:** `apps/api/src/modules/payment/reconciliation.ts`, `list_pending_upi_for_reconciliation`
- **Actual:** `take: 50` plus SQL `LIMIT 100`. Oldest rows are selected; a flood of stuck CREATED rows can starve newer ones for a tick.
- **Impact:** Missed-webhook recovery delayed under load. No Phase 8 metrics on pending age.
- **Recommended:** Keyset pagination by `created_at, id` across worker ticks.

### M7 — INR is hardcoded in the adapter

- **Severity:** MEDIUM
- **File:** `apps/api/src/modules/payment/razorpay-provider.ts`, `payment-service.ts`
- **Actual:** Create sends `INR`; non-INR provider currency is rejected. Matches India V1.
- **Impact:** A later multi-currency location cannot use this adapter without a change. Correct for V1.
- **Recommended:** Keep; drive currency from order snapshot when product expands.

### M8 — Frontend tests do not exercise Razorpay.js or polling-to-token

- **Severity:** MEDIUM
- **File:** `apps/api/test/phase7-checkout-ui.test.ts`
- **Actual:** Unit tests cover config gating and browser-callback no-op. Kiosk poll-for-token and script `onerror` are not rendered in a browser.
- **Impact:** A future kiosk change could show token from `browser_acknowledged` without a failing test if someone bypasses the helper.
- **Recommended:** Component test: after `browser_acknowledged`, token UI still empty until order GET returns CONFIRMED.

### M9 — `order.paid` treated as captured without extra capture proof

- **Severity:** MEDIUM
- **File:** `apps/api/src/modules/payment/razorpay-provider.ts` `mapProviderStatus`
- **Actual:** `eventType === "order.paid"` → `SUCCEEDED`. Entity still requires `id` + numeric `amount`.
- **Impact:** If Razorpay ever emitted `order.paid` without a captured payment entity, we would finalize. Unlikely with current payloads.
- **Recommended:** Require entity status `captured` or captured amount fields even for `order.paid`.

### M10 — `findPaymentForProviderEvent` returns the first of two matches

- **Severity:** MEDIUM
- **File:** `apps/api/src/modules/payment/webhook-service.ts`
- **Actual:** `take: 2` then `matches[0]`. No error if two rows match the same provider id/order id under one account.
- **Impact:** A data bug could apply capture to the wrong attempt.
- **Recommended:** If `matches.length !== 1`, fail inbox processing (retryable) rather than pick arbitrarily.

---

## Specified MEDIUM search (checklist)

| Check | Result |
|---|---|
| Poor checkout cancel UX | M1 |
| Provider SDK version not pinned | M2 (HTTP client) |
| Insufficient provider latency metrics | M3 |
| Provider metadata too verbose | M4 |
| No admin provider status | M5 (configured/missing exists; no health probe) |
| Reconciliation batch pagination | M6 |
| Hardcoded INR unnecessarily | M7 (necessary for V1) |
| Frontend script loading failure UX | Addressed in kiosk error string; not browser-tested (M8) |
| Missing UI test | M8 |

---

## Residual risk accepted for external review

H1–H5 should be decided by the reviewer. They do not create a second normal `SUCCEEDED` payment, a second token, client-controlled amount, trusted browser checkout, or an adapter that confirms orders.

PHASE 7 STATUS: READY FOR EXTERNAL REVIEW
