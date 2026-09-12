# PHASE-7-REMEDIATION-REPORT

## 1. Executive summary

Phase 7 focused remediation (R1–R10) is implemented without a second payment flow. Razorpay remains the only real PSP. `PaymentFinalizationService.finalizeCapturedPayment` remains the only successful-payment writer. Browser checkout is still UX only. No automatic live refunds. No Phase 8 work.

**Tests:** **254/254** passing (243 Phase 7 baseline + 11 remediation/UI tests).

## 2. R1 reconciliation transaction split

`reconcilePendingPayments` now takes a `TenantRunner`, not an open `TenantDb`.

- **TX1** `listReconcileCandidates` — payment id + immutable provider refs; commit
- **network** `getPaymentStatus` — no tenant transaction
- **TX2** `applyReconciledProviderStatus` — re-read payment, lock order then payments, apply / `finalizeCapturedPayment`

Provider timeout/error on payment A is logged with safe ids and does not mark FAILED; payment B continues. Worker `sweepPaymentReconciliation` no longer wraps the whole org in one TX.

## 3. R2 webhook-secret separation

For `provider === "RAZORPAY"`, the webhook route requires `webhook_secret_ref`. Missing ref → `PAYMENT_PROVIDER_CONFIGURATION_INVALID`, no inbox insert. HMAC signed with the API key secret is rejected. `MOCK_UPI` may still use `secret_ref`.

## 4. R3 provider-create uncertainty model

New payment columns (not business status):

`provider_create_status`: `NOT_STARTED` | `IN_FLIGHT` | `ATTACHED` | `UNCERTAIN` | `FAILED`

Plus `provider_create_started_at`, `provider_create_last_error`, `provider_create_retry_after`.

Create timeout/unavailable after TX1 marks **UNCERTAIN**. Payment stays `CREATED` / unpaid.

## 5. Uncertain-create recovery behavior

Before another `POST /orders` for an UNCERTAIN/IN_FLIGHT attempt:

- `RazorpayPaymentProvider.findCreatedOrder` — `GET /orders?receipt={paymentId}&count=5`
- Found → TX2 ATTACHED on the same local payment
- Not found inside 120s safety window → stay UNCERTAIN, no second POST
- After the window → one more create is allowed

Limitation: recovery depends on Razorpay’s receipt query. If that list is empty, TokenSystem keeps UNCERTAIN for the safety window rather than blindly creating.

## 6. Customer behavior during uncertainty

Customer payment view instruction: “Checking payment setup. Please wait or retry shortly.” Not paid. Kiosk shows the instruction and “Check payment setup” (same create endpoint; lookup, not a blind POST). Token appears only after server CONFIRMED.

## 7. Operational visibility

`GET /locations/:locationId/payments/provider-create-watch` (staff `provider_account.write` or `payment.cash_confirm`): payment id, order number, provider, provider-create state, age, last safe error. No secrets. Admin lists the same rows.

## 8. R4 SECURITY DEFINER hardening

Dropped `lookup_provider_account_by_id(uuid)`.

New: `lookup_provider_account_by_id(p_organization_id, p_provider_account_id)` with `organization_id AND id`, `SET search_path = pg_catalog, public`, PUBLIC revoked, `tokensystem_app` only.

Credential loader requires `{ organizationId, providerAccountId }` already established by the payment flow. Org B + Org A account → no row.

## 9. R5 account-scoped webhook test

Two Razorpay TEST accounts, same `X-Razorpay-Event-Id`, each signed with its own webhook secret. Both accepted independently; two inbox rows; replay is duplicate only on that account.

## 10. R6 order.paid capture proof

`order.paid` is **not** SUCCEEDED unless the payment entity `status === captured` (or `payment.captured`). Authorized `order.paid` stays PENDING. Reconciliation can later see captured truth and finalize.

## 11. R7 ambiguous payment matching

`findPaymentForProviderEvent` requires exactly one match. `>1` → `PAYMENT_PROVIDER_IDENTITY_AMBIGUOUS`, inbox `processing_error`, not processed, neither payment finalized.

## 12. R8 logger redaction

Redaction covers `keySecret`, `webhookSecret`, and keys matching `/secret|authorization|signature|password|cookie/i`. Test writes a real pino destination and asserts serialized output does not contain secret values.

## 13. R9 frontend authoritative-state regression

`kioskPaymentPresentation(order)` uses only server order status/token. Browser `browser_acknowledged` + `AWAITING_PAYMENT` → not paid, no token. `CONFIRMED` + token 42 → Paid + 42. Kiosk heading/token use this helper.

## 14. Documentation updates

- `docs/payment-architecture.md` — TX1/network/TX2, UNCERTAIN, separate webhook secret, sole finalizer
- `docs/implementation-context.md` — Phase 7 remediated; do not start Phase 8
- `docs/code-flow-map.md` — Real PSP flow including UNCERTAIN and reconcile TX split

## 15. Schema/migrations

`apps/api/prisma/migrations/20260912180000_phase7_remediation/migration.sql`

- `payments` provider-create columns + CHECK
- Replace 1-arg DEFINER lookup with org-bound 2-arg function

No new provider-specific tables. Existing payment FKs/uniques unchanged.

## 16. Tests added

- `test/phase7-remediation.test.ts` (10) — R1–R8
- Extra R9 case in `test/phase7-checkout-ui.test.ts`

Existing Phase 4/7 reconcile callers updated to the new `TenantRunner` signature.

## 17. Full test results

```text
Test Files  36 passed (36)
Tests       254 passed (254)
```

## 18. PostgreSQL concurrency

R1 webhook-between-TX1/TX2 and Phase 7 webhook+reconcile race: one token, one `OrderConfirmed`. Webhook apply retries once on deadlock; reconcile TX2 uses the same order-then-payments lock order.

## 19. Security regression

Razorpay webhook secret is not the API key secret. DEFINER lookup is org-bound. API list/watch omit secrets. Logger sink test proves redaction. Mock simulate still production-disabled.

## 20. Payment-authority regression

AUTHORIZED / `order.paid` without captured status do not finalize. UNCERTAIN is not paid. Mismatch / duplicate / late-capture unchanged. Adapter still does not confirm orders.

## 21. Known limitations

- Receipt recover is bounded (`count=5`). If Razorpay does not return the receipt, UNCERTAIN holds for 120s before another POST.
- No automatic Razorpay refunds
- Webhook/reconcile concurrent finalize can deadlock once; webhook retries apply once
- INR-only India V1

## 22. Exact files changed

**New:** `20260912180000_phase7_remediation/migration.sql`, `test/phase7-remediation.test.ts`

**Updated:** `reconciliation.ts`, `payment-sweep.ts`, `payment-service.ts`, `payment-routes.ts`, `webhook-service.ts`, `razorpay-provider.ts`, `razorpay-credentials.ts` (module + infrastructure), `provider.ts`, `memory-razorpay-client.ts`, `payment-errors.ts`, `errors.ts`, `logger.ts`, `schema.prisma`, `routes.ts`, `packages/shared` payment exports, kiosk `App.tsx` / `api.ts` / `razorpay-checkout.ts`, `apps/admin/src/App.tsx`, Phase 4/7 tests, `setup-env.ts`, `docs/payment-architecture.md`, `docs/implementation-context.md`, `docs/code-flow-map.md`

Plus this report and `PHASE-7-REMEDIATION-VALIDATION.md`.

## 23. Explicit confirmation no Phase 8

Phase 8 was not started. No reporting dashboards, backup automation, metrics platform, load-test campaign, or extra deployment hardening.
