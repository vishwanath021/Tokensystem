# Testing Strategy

Status: Phase 0 design — **remediated 2026-08-30**

## 1. Layers

| Layer | Tool | What it protects |
|---|---|---|
| Unit | Vitest | Pricing, tax rounding, availability, state guards, `canAccessLocation`, eventId hash |
| Domain | Vitest + test DB | Aggregates and state machines |
| Integration | Vitest + PostgreSQL | Prisma, token sequence, inbox, **RLS**, unique indexes, finalize |
| API | Vitest + Fastify inject | Auth, HMAC, Zod, tenant isolation, idempotency, orderAccessToken |
| Contract | Zod in `packages/shared` | App ↔ API types |
| E2E | Playwright | Kiosk / cashier / kitchen journeys (mock pay) |
| Provider adapter | Vitest | Mock + fixtures; no live PSP in CI |

One runner: Vitest.

## 2. Database tests

Real PostgreSQL. Do not mock Prisma for token, payment, tenant, or RLS tests.

Seed org A and org B always when testing isolation. Inject a `Clock` port for schedules.

## 3. Critical scenarios (must pass before payments are “done”)

### Original set

| Scenario | Layer |
|---|---|
| Anonymous UPI happy path | Domain + API + E2E |
| Cash: unpaid not in kitchen; cashier confirm → token + kitchen | Domain + API + E2E |
| Failed payment; retry new attempt; one token | Domain + API |
| Duplicate webhook after success | Integration |
| Duplicate placeOrder (same idempotency key) | API |
| Concurrent token generation | Integration |
| Printer offline after confirm; retry; reprint | Integration |
| Sold-out at place | Domain + API |
| Menu schedule breakfast hidden at 3 PM location time | Domain |
| Multi-station: 3 tasks, 1 token, READY only when all required done | Domain |
| Order ready → token display payload | API |
| Refund after confirm | Domain + API |
| Tenant isolation org B vs org A | API + **DB RLS** |
| Realtime reconnect snapshot | E2E / API |
| Amount mismatch on webhook | Integration |
| Static/manual UPI is not auto-confirmed | API negative |
| cashEnabled=false rejects cash | API |
| Kitchen cannot mark unpaid order | API |

### Remediation set (required)

| Scenario | Expected |
|---|---|
| Payment succeeds after order **EXPIRED** | Reopen CONFIRMED; one token; ≥1 required task; audit `UNEXPIRE_ON_CAPTURE` |
| Payment succeeds after unpaid **CANCELLED** (never confirmed) | Reopen; same as above |
| Provider sends webhook **twice concurrently** | One finalize; one token; both eventually 200; no double tasks |
| Worker **crashes before commit** | No SUCCEEDED; provider retry / recon finalizes once |
| Worker **crashes after commit before HTTP 200** | Provider retry → 200; no second token |
| **Second successful capture** (other provider_payment_id) | `SUCCEEDED_DUPLICATE`; `DOUBLE_CAPTURE_DETECTED`; one token |
| **Two simultaneous payment attempts** | One live row; unique index; other reuses or fails |
| Customer **refreshes kiosk after payment** | `orderAccessToken` still shows token |
| **Next customer** uses same kiosk | Cannot read previous order (no latest-order; no leftover token in new session) |
| Mobile customer tries **another order UUID** | 404 without that order’s access token |
| **Cashier confirm races expiry** | One winner; either CONFIRMED or EXPIRED then late-capture reopen; never paid+stuck |
| Two token allocations concurrently | Unique numbers; unique order_id |
| **No kitchen routing** configured | MAIN task created; not READY vacuously |
| **All optional** stations (`is_required_for_ready=false`) | Finalize **fails** until MAIN/required exists |
| **Required task cancelled** | Order CANCELLED; not READY |
| Printer offline | Order CONFIRMED; job retries |
| **Print job insert failure** | Finalize rolls back; retry succeeds; no SUCCEEDED without confirm |
| **Two outbox workers** claim same row | SKIP LOCKED; one processes; handler idempotent |
| Tenant A queries tenant B id | 404; RLS empty |
| Restaurant manager queries **sibling restaurant** | 404 |
| **Device request replay** (same ts+hash) | 401/409 |
| **Valid device HMAC** | 200 / authorized |
| **Invalid HMAC** (wrong signature) | 401 |
| **Wrong signing key** (other device’s key) | 401 |
| **Rotated key** (old signature after rotate) | 401; new key succeeds |
| **Revoked device** | 401 |
| **Expired timestamp** (`|ts-now| > 60s`) | 401 |
| **Revoked kiosk** | 401 |
| Invalid webhook **unknown provider account** | 404 |
| Webhook account **belongs to another org** than payment | Reject; no finalize; alert |
| **Same PSP event id `123` on account A and account B** | Both accepted; two inbox rows; no unique clash |
| **Same PSP payment id `pay_123` on account A and account B** | Both persist; no unique clash; lookups stay account-scoped |

## 4. Concurrency notes

- Token race: N parallel finalizes → tokens `1..N` unique.
- Webhook race: two identical events → one confirm.
- Live-attempt race: two `PENDING` inserts → one unique-index winner.

## 5. E2E (Playwright)

Mock provider, mock print, no live SMS.

1. Kiosk add items → place → mock pay → token via access token
2. Second kiosk session does not see order 1
3. Cashier cash confirm
4. Kitchen mark ready → token display
5. Expire unpaid order, then mock capture → token appears

## 6. Quality gates (Phase 1+)

- Domain money, finalize matrix, and `canAccessLocation` tests required for merge
- Isolation + RLS test required for any new tenant repository
- No `any` on payment verification paths
