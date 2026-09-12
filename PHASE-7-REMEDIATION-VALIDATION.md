# PHASE-7-REMEDIATION-VALIDATION

Adversarial validation of R1–R10 against source and tests. Findings were not auto-fixed after this document.

---

## R1 — Provider HTTP outside tenant TX

**PASS**

`reconcilePendingPayments` lists candidates in TX1, calls `getPaymentStatus` with no `TenantDb` in scope, then TX2 re-reads and finalizes. Test asserts `open === 0` on every provider GET. Failure A (`timeoutNext`) leaves A unpaid and still finalizes B. Webhook between TX1/TX2 yields one token.

## R2 — Razorpay webhook secret separate

**PASS**

Razorpay requires `webhook_secret_ref`. Missing → 502 configuration, inbox count unchanged. HMAC with `RAZORPAY_KEY_SECRET` → 401. Valid webhook secret works. Mock route still verifies with `secret_ref`.

## R3 — Create uncertainty + recovery

**PASS**

`timeoutAfterCreate` stores a provider order then times out → local `UNCERTAIN`, instruction set, not paid. Immediate retry does not increment `createPostCount`; receipt lookup attaches the same payment. Webhook on the recovered order finalizes once. Unresolved lookup inside 120s stays UNCERTAIN with one live row.

Limitation (documented, not a fail): live Razorpay must honor `GET /orders?receipt=`. If it does not, the safety window holds UNCERTAIN.

## R4 — DEFINER lookup org-bound

**PASS**

Function arity is 2. Org B + Org A account → no row. Org A + Org A → row. Staff list/by-public-id omit secret values. Create/webhook/reconcile still resolve credentials via `{ organizationId, providerAccountId }`.

## R5 — Account-scoped event id

**PASS**

Same `X-Razorpay-Event-Id` on two TEST accounts, each signed with its own webhook secret: both 200 non-duplicate, two inbox rows, replay duplicate only on that account.

## R6 — `order.paid` capture proof

**PASS**

`order.paid` + `authorized` → no token, order still `AWAITING_PAYMENT`. Reconciliation after captured provider state finalizes once. `order.paid` + `captured` is treated as captured evidence.

## R7 — Ambiguous provider identity

**PASS**

Two payments, same `provider_order_id`, different `provider_payment_id`. Captured webhook → `PAYMENT_PROVIDER_IDENTITY_AMBIGUOUS`, neither order confirmed, no token, inbox `processed_at` null with sanitized error.

## R8 — Logger redaction

**PASS**

Captured pino destination does not contain `s3cret-value`, key secret, webhook secret, `Basic abc`, or signature hex. Output contains `[redacted]`.

## R9 — Frontend authoritative state

**PASS**

`kioskPaymentPresentation` ignores browser success. `AWAITING_PAYMENT` → not paid, no token. `CONFIRMED` + 42 → Paid + 42. Kiosk heading/token use the helper only.

## R10 — Documentation

**PASS**

`docs/payment-architecture.md`, `docs/implementation-context.md`, and `docs/code-flow-map.md` state TX1/network/TX2, UNCERTAIN ≠ paid, receipt recover before another POST, webhook/reconcile authority, sole finalizer, and separate Razorpay secrets.

---

## Specified authority checks

| Check | Result |
|---|---|
| No provider HTTP inside reconciliation tenant TX | **PASS** |
| Reconciliation re-reads after HTTP | **PASS** |
| Razorpay never falls back webhook secret → API key | **PASS** |
| Create timeout does not immediately POST another order | **PASS** |
| UNCERTAIN never treated as paid | **PASS** |
| Recovery can attach a prior provider order | **PASS** (memory receipt list; live API limitation documented) |
| DEFINER lookup organization-bound | **PASS** |
| Same event id, two Razorpay accounts independent | **PASS** |
| `order.paid` without captured evidence does not finalize | **PASS** |
| Ambiguous identity never uses `matches[0]` | **PASS** |
| Logger test proves emitted output | **PASS** |
| Browser success alone never shows paid/token | **PASS** |
| `PaymentFinalizationService` sole finalizer | **PASS** |
| No second token / `OrderConfirmed` | **PASS** |
| No automatic live refund | **PASS** |
| No Phase 8 | **PASS** |

---

## New CRITICAL / HIGH search

| Check | Result |
|---|---|
| Second payment flow | **Not found** |
| Browser confirms order | **Not found** |
| AUTHORIZED paid | **Not found** |
| UNCERTAIN confirms | **Not found** |
| Adapter finalizes | **Not found** |
| Live refunds | **Not found** |
| Bare UUID DEFINER lookup | **Not found** (1-arg function dropped) |
| Webhook+reconcile deadlock loses money | **Mitigated.** Same lock order + webhook apply retries once + reconcile skips deadlock. Residual: a rare double-deadlock leaves inbox retryable; captured money is not marked FAILED. **MEDIUM** residual, not CRITICAL. |

No new CRITICAL finding. No HIGH that reopens payment authority.

---

## Residual accepted for review

Receipt recover depends on Razorpay `GET /orders?receipt=`. Concurrent webhook/reconcile can deadlock once; retry/skip preserve one token.

PHASE 7 REMEDIATION STATUS: READY FOR EXTERNAL REVIEW
