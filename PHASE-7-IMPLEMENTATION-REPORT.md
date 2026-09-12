# PHASE-7-IMPLEMENTATION-REPORT

## 1. Executive summary

Phase 7 adds one real PSP — **Razorpay** — to the approved Phase 4 payment architecture. Create, webhook, and reconciliation all still converge on `PaymentFinalizationService.finalizeCapturedPayment(paymentId)`. The adapter never confirms an order, allocates a token, provisions kitchen work, prints, or notifies.

Create no longer holds a tenant transaction across the provider HTTP call (TX1 reserve → network → TX2 attach). Browser Razorpay checkout is UX only. Server webhook or reconciliation is authoritative.

**Tests:** **243/243** passing (224 Phase 0–6 baseline + 19 Phase 7 tests, including real PostgreSQL concurrency). No Phase 8 work.

## 2. Provider selected and why

**Razorpay.** The repository and Phase 0 docs recommend Razorpay first. Cashfree is listed as an enum/alternative only and is rejected at provider-account create (`CASHFREE is not enabled`). One adapter only.

## 3. Docs/ADRs read

- `docs/implementation-context.md`, `docs/architecture.md`, `docs/payment-architecture.md`
- `docs/domain-model.md`, `docs/code-flow-map.md`, `docs/implementation-roadmap.md`
- ADR 0005 (PaymentProvider port, CHECKOUT shape, account-scoped inbox ids)
- Phase 4 implementation + remediation reports (finalizer, inbox, one-live-attempt, late capture)
- Existing runtime: `PaymentProvider`, `createOrderPaymentHandlingRace`, `upsertWebhookInbox` / `applyRecordedWebhook`, `finalizeCapturedPayment`, `reconcilePendingPayments`, `provider_accounts.secret_ref`

## 4. Existing Phase 4 architecture reused

- `PaymentProvider` port (`createPayment`, `getPaymentStatus`, `verifyWebhook`)
- `UpiAction.CHECKOUT` = `publicCredentialRef` + `sessionId` only (no Razorpay.js option bag)
- `payments` + `provider_accounts` + `inbox_events` + `payment_events` + `refunds` (refund-required only)
- One live `CREATED|PENDING` UPI attempt per order (shared by mock and Razorpay)
- Webhook inbox unique `(provider_account_id, provider_event_id)`
- `finalizeCapturedPayment` owns amount check, one normal success, late capture, duplicate capture, token, `OrderConfirmed`
- Worker expiry + reconciliation sweeps
- TenantDb / FORCE RLS / HMAC kiosk / staff RBAC / secret_ref

## 5. Provider adapter

`RazorpayPaymentProvider` implements the existing port:

- `createPayment` — Razorpay Orders API (`POST /orders`, `payment_capture: 1`)
- `verifyWebhook` — HMAC on exact raw body, then normalize
- `getPaymentStatus` — payment or order-payments lookup for reconciliation
- AUTHORIZED / `authorized` → domain `PENDING` (not captured)

No `cancelPayment` was added; it is not on the approved interface.

## 6. Provider client/SDK

Typed HTTP client (`createFetchRazorpayClient`), not the official Razorpay Node SDK.

- Isolated behind `RazorpayClient`
- 8s timeout via `AbortController`
- Basic auth from resolved key id/secret
- `Idempotency-Key` on create
- Test double: `MemoryRazorpayClient`

SDK was skipped because webhook verification and timeout/idempotency behavior need to stay explicit.

## 7. Provider account resolution

Reuse `provider_accounts` + location `providerAccountId`, then location-scoped UPI account, then org default. `RAZORPAY` participates in `UPI_PROVIDER_ACCOUNT_TYPES` with mock. Create rejects Cashfree.

Account identifies: provider, `environment` (TEST/LIVE), `externalMerchantId`, `publicCredentialRef`, `secretRef`, `webhookSecretRef`, active status, `publicId` for webhooks.

Credential load uses `app.lookup_provider_account_by_id` (SECURITY DEFINER) because FORCE RLS hides `provider_accounts` from `findUnique` on the app role.

## 8. Secret management

- Secrets are `env:` / `vault:` refs only (raw secrets rejected on write)
- Local/test: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`
- Per-account refs, not one hardcoded global account
- API list/create return `secretConfigured` / `publicCredentialConfigured` / `webhookSecretConfigured` — never secret values
- Frontend receives resolved **key id** only (`rzp_test_…` / `rzp_live_…`)
- Logger redacts `secret`, `secretRef`, `x-razorpay-signature`

## 9. Create-payment flow

`POST /orders/:orderId/payments` unchanged conceptually:

1. Device/catalog + order-access
2. Reject client `amount` / tenant / provider fields
3. Load `AWAITING_PAYMENT` order; amount = `orders.totalPaise`, currency `INR`
4. One-live-attempt check
5. Resolve provider account
6. TX1 insert/reuse `CREATED` UPI (`idempotencyKey = paymentId`)
7. `RazorpayPaymentProvider.createPayment`
8. TX2 persist provider order id + CHECKOUT action
9. Return customer-safe checkout data

## 10. Network-call transaction boundaries

Create:

- **TX1** `reserveOrderPayment` — validate + reserve; commit
- **network** — Razorpay `POST /orders`
- **TX2** `attachProviderSession` — persist provider ids

No `FOR UPDATE` is held across HTTP on create. Unique-constraint losers reopen a new TX and reuse the live row.

Reconciliation still runs provider GET inside the existing worker tenant TX (Phase 4 shape). Called out in the self-review.

## 11. Provider idempotency/reference model

- Local `payments.idempotency_key` = payment attempt id
- Sent as Razorpay `Idempotency-Key`
- Razorpay `receipt` = payment id (hyphens stripped, max 40)
- Notes: `paymentId`, `orderId`, `locationId` only — no order-access token, device secret, or staff session
- Timeout/unavailable leaves `CREATED` so retry reuses the same row and same idempotency key
- Non-retryable create failure marks the row `FAILED` so a replacement live attempt is allowed
- Razorpay documents Idempotency-Key replay for a limited window; a timeout before we see the first response can still create a second provider order if the provider did not record the key (known limitation)

## 12. Frontend checkout flow

Kiosk:

1. `POST /orders/:id/payments` `{ method: "UPI" }`
2. Launch Razorpay.js only from server `CHECKOUT` + key id + `order_id`
3. Browser handler / dismiss never set paid/token
4. Poll `GET /orders/:id` (4s) for `CONFIRMED` + token
5. Cancel/dismiss stays on the live attempt (“Reopen checkout”)
6. Script load failure shows a retryable error

## 13. Webhook endpoint

- `POST /webhooks/payments/razorpay/:publicId`
- Existing `POST /webhooks/payments/:publicId` still serves mock
- Public id only — internal UUID is not required on the URL
- Account resolved via `lookup_provider_account_by_public_id`
- Webhook secret = `webhook_secret_ref` (fallback `secret_ref` for mock compatibility)
- 256 KiB body limit + IP rate limit
- Processed duplicate → **2xx** `{ duplicate: true }`

## 14. Raw-body signature verification

`request.rawBody` bytes are HMAC-SHA256’d with the webhook secret (`X-Razorpay-Signature`). JSON is parsed only after a valid signature. Reserialized JSON with the original signature fails. Invalid/missing signature → 401, no inbox insert.

## 15. Event normalization

Adapter-owned mapping (no provider names on business enums):

| Razorpay | Domain |
|---|---|
| `payment.captured` / status `captured` / `order.paid` | `SUCCEEDED` |
| `payment.failed` / `failed` | `FAILED` |
| `payment.authorized` / `authorized` / other | `PENDING` |

Event id: `X-Razorpay-Event-Id`, else body `id`, else approved `fallbackWebhookEventId` (account-scoped hash).

Sanitized payload: event type, provider payment/order id, status, amount. No customer PII, no secrets.

## 16. Webhook inbox integration

verify → normalize → `upsertWebhookInbox` → `applyRecordedWebhook` → `finalizeCapturedPayment` → `processed_at`.

Payment lookup is account-scoped by `provider_payment_id` **or** `provider_order_id` (create stores `order_…`; capture later brings `pay_…`). Captured `pay_*` is written onto the attempt before finalize.

## 17. Captured semantics

Only domain `SUCCEEDED` (captured / order.paid) calls `finalizeCapturedPayment`. That writer still owns:

- amount vs `payments.amountPaise` / `orders.totalPaise`
- one normal `SUCCEEDED`
- token + `OrderConfirmed`
- late capture reopen
- duplicate capture

## 18. AUTHORIZED handling

`authorized` / `payment.authorized` → `PENDING`. Inbox is marked processed. Order stays `AWAITING_PAYMENT`. No token. Auto-capture (`payment_capture: 1`) is requested at order create so captured is the intended paid state.

## 19. Amount mismatch

Unchanged: `CAPTURED_MISMATCH`, captured amount recorded, order not confirmed, no token, refund-required row. Replacement follows existing Phase 4 remediation rules.

## 20. Duplicate capture

Unchanged: second distinct success → `SUCCEEDED_DUPLICATE`, no second token, one `OrderConfirmed`, refund-required operational path.

## 21. Late capture

Unchanged finalizer: locally expired order/payment + later captured webhook still confirms and allocates one token. Not discarded.

## 22. Reconciliation

Worker `sweepPaymentReconciliation` → `list_pending_upi_for_reconciliation` (now includes `provider_order_id`) → `getPaymentStatus` → same `finalizeCapturedPayment`.

Protects missed webhooks. Later webhook does not allocate a second token.

Timeout/query failure: leave current `CREATED`/`PENDING`; do not mark `FAILED`.

Batch: 50 pending + 20 SUCCEEDED orphans per org tick.

## 23. Timeout/retry/error mapping

| Kind | Customer code | HTTP | Local attempt |
|---|---|---|---|
| Abort / timeout | `PAYMENT_PROVIDER_TIMEOUT` | 504 | stays `CREATED` (retryable) |
| Network | `PAYMENT_PROVIDER_UNAVAILABLE` | 502 | stays `CREATED` |
| Bad JSON / amount | `PAYMENT_PROVIDER_RESPONSE_INVALID` | 502 | `FAILED` (replaceable) |
| Missing/mismatched keys | `PAYMENT_PROVIDER_CONFIGURATION_INVALID` | 502 | `FAILED` |
| Bad webhook HMAC | `WEBHOOK_INVALID` | 401 | no inbox |

No raw SDK errors to the customer. No distributed circuit breaker.

## 24. Test/live separation

- `provider_accounts.environment` CHECK (`TEST`/`LIVE`)
- `assertRazorpayEnvironmentMatch`: LIVE cannot use `rzp_test_`; TEST cannot use `rzp_live_`
- Admin “Add TEST Razorpay” writes TEST + env refs
- Mock simulate remains `NODE_ENV !== "production" && MOCK_PAYMENT_TEST_ENDPOINTS`

## 25. Security/logging

- Key secret and webhook secret absent from payment/account JSON
- Webhook logs: provider, event id, provider payment id, status, amount — not raw body, not signature
- `inbox.processing_error` sanitized
- Order-access / device signing keys are not sent in Razorpay notes
- Cross-org `GET /provider-accounts/by-public-id/:publicId` → 404
- Wrong account webhook (mock public id + Razorpay body) rejected

## 26. Audit/observability

Audited: provider account create (`PROVIDER_ACCOUNT_CHANGED` without secrets). Existing finalizer audits mismatch / duplicate / confirm.

Not audited: every reconciliation GET.

Latency: client records elapsed time internally; structured create/webhook counters are not a metrics platform (Phase 8).

## 27. RLS/FKs

No new provider-specific tables. `provider_accounts` / `payments` / `inbox_events` keep ENABLE+FORCE RLS and existing FKs/uniques (including account-scoped provider payment id and inbox event id). Existing FORCE RLS tests remain green.

## 28. UI changes

- Kiosk: “Pay with UPI”, hosted checkout, processing copy, poll for token, reopen/cancel without marking paid
- Admin: provider account card — environment, configured/missing flags, webhook path; no secret display; TEST Razorpay via env refs
- No raw-secret persistence UI

## 29. Method documentation

New/changed methods have 2–3 line JSDoc (owner, caller, side effect). Examples: `RazorpayPaymentProvider.createPayment`, `createRazorpayCredentialLoader`, `createOrderPaymentHandlingRace`, `reserveOrderPayment`, `attachProviderSession`, kiosk checkout helpers.

## 30. code-flow-map update

`docs/code-flow-map.md` — **Real PSP (Razorpay)** section: create → checkout; webhook → inbox → finalize; missed webhook → reconcile → finalize.

## 31. Tests added

- `test/phase7-razorpay.test.ts` (14) — create amount/currency/public key, retry/idempotency, timeout, invalid response, TEST/LIVE mix, captured webhook + duplicate 2xx, signature/raw-body/reserialize/oversized, AUTHORIZED, failed replaceable, mismatch, duplicate capture, late capture, reconcile + later webhook, reconcile timeout, account scope, mock simulate production-disabled, secrets not in API/notes
- `test/phase7-concurrency.test.ts` (4) — parallel create; parallel capture; webhook vs reconcile; two captures
- `test/phase7-checkout-ui.test.ts` (1) — checkout only from server CHECKOUT; browser success/cancel do not mark paid

## 32. Full test results

```text
Test Files  35 passed (35)
Tests       243 passed (243)
```

Previous approved baseline 224/224 remains green.

## 33. PostgreSQL concurrency

Real PostgreSQL:

- Parallel customer create → one live attempt (unique index + race reuse)
- Parallel same captured event → one token, one `OrderConfirmed`
- Webhook + reconciliation race → one finalize
- Two distinct captures → `SUCCEEDED` + `SUCCEEDED_DUPLICATE`, one token

## 34. Failure isolation

- Razorpay timeout/unavailable: order stays `AWAITING_PAYMENT`, no token, no kitchen, retryable error
- Invalid provider response: attempt `FAILED`, replacement allowed
- Webhook processing failure: inbox stays retryable (`processed_at` null + sanitized error); already-finalized core state is not rolled back
- AUTHORIZED / failed provider payment: no kitchen, no token

## 35. Known limitations

- No official Razorpay SDK (typed fetch client)
- No automatic live refunds; `refund_required` only
- No admin “test connection” probe
- Reconciliation still issues provider HTTP inside the worker tenant transaction (see self-review)
- Razorpay Idempotency-Key window: a create timeout can theoretically yield a second provider order
- INR-only (India V1)
- Checkout UI tests are helper/unit tests, not a browser E2E against Razorpay.js
- Observability is structured logs, not a metrics product

## 36. Architecture deviations

- HTTP client instead of official SDK (port unchanged)
- `app.lookup_provider_account_by_id` added so credential load works under FORCE RLS
- Create split into two tenant transactions (required; does not change finalization authority)
- Webhook payment lookup also matches `provider_order_id` because Orders API returns `order_…` before `pay_…`
- `createOrderPaymentHandlingRace` accepts a registry **or** a single `PaymentProvider` so Phase 4 concurrency tests keep passing

No second payment flow. No Phase 8 reporting/hardening platform.

## 37. Exact files changed (Phase 7)

**New**

- `apps/api/prisma/migrations/20260912170000_phase7_razorpay/migration.sql`
- `apps/api/prisma/migrations/20260912170100_phase7_account_lookup/migration.sql`
- `apps/api/src/modules/payment/razorpay-client.ts`
- `apps/api/src/modules/payment/razorpay-credentials.ts`
- `apps/api/src/modules/payment/razorpay-provider.ts`
- `apps/api/src/modules/payment/memory-razorpay-client.ts`
- `apps/api/src/modules/payment/provider-registry.ts`
- `apps/api/src/infrastructure/razorpay-credentials.ts`
- `apps/kiosk/src/razorpay-checkout.ts`
- `apps/api/test/phase7-razorpay.test.ts`
- `apps/api/test/phase7-concurrency.test.ts`
- `apps/api/test/phase7-checkout-ui.test.ts`

**Updated**

- `packages/shared/src/payment.ts`
- `apps/api/prisma/schema.prisma`
- `apps/api/src/modules/payment/payment-service.ts`
- `apps/api/src/modules/payment/payment-routes.ts`
- `apps/api/src/modules/payment/webhook-service.ts`
- `apps/api/src/modules/payment/reconciliation.ts`
- `apps/api/src/modules/payment/payment-errors.ts`
- `apps/api/src/modules/tenant/tenant-service.ts`
- `apps/api/src/app/context.ts`
- `apps/api/src/app/routes.ts`
- `apps/api/src/worker.ts`
- `apps/api/src/infrastructure/payment-sweep.ts`
- `apps/api/src/infrastructure/bootstrap.ts`
- `apps/api/src/lib/crypto.ts`
- `apps/api/src/lib/logger.ts`
- `apps/api/test/helpers.ts`
- `apps/api/test/setup-env.ts`
- `apps/kiosk/src/App.tsx`
- `apps/admin/src/App.tsx`
- `docs/code-flow-map.md`
- `.env.example`

Plus this report and `PHASE-7-SELF-REVIEW.md`.

## 38. Explicit confirmation no Phase 8

Phase 8 was not started. No business reporting, sales dashboards, backup automation, production metrics platform, load-testing campaign, or deployment hardening beyond PSP necessities (timeouts, TEST/LIVE guards, webhook size, secret refs).
