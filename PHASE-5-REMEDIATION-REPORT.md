# Phase 5 remediation report

## 1. Executive summary

Focused remediation of the accepted Phase 5 external-review items. The Phase 5 kitchen architecture was not redesigned:

- paid-only kitchen provisioning
- `OrderConfirmed` → `KitchenProvisioningService`
- stable catalogKey routing and MAIN/default fallback
- idempotent provisioning, required-task READY, order-first locking
- station-bound KDS, transactional outbox, token display
- no printing / SMS / WhatsApp

`PaymentFinalizationService.finalizeCapturedPayment` remains the only paid-order writer and still does **not** insert kitchen tasks.

**Tests:** 186/186 passing (previous 177 plus 9 remediation tests).

Phase 6 was not started.

## 2. R1 WS ticket design

Browser WebSockets cannot set HMAC headers. Device sockets no longer put `x-device-id`, `x-device-ts`, or `x-device-sign` in the query string.

Flow:

1. Paired device `POST /devices/me/ws-ticket` with existing Phase 1 HMAC headers and `{ purpose }`.
2. Server verifies HMAC / replay / device status / type as a normal HTTPS request (`request.rawBody`).
3. Server issues a 32-byte cryptographically random ticket (`base64url`).
4. Browser opens `/ws/kitchen` or `/ws/token-display` with only `ticket` + `locationId`.
5. Server looks up the **hash**, checks purpose/location/expiry/device status, and consumes the ticket once.
6. Staff cookie WebSocket authentication is unchanged and still Origin-validated.

Purposes: `KITCHEN_WS`, `TOKEN_DISPLAY_WS`. Cross-purpose is denied. This is not a second device signing-key system.

## 3. Ticket lifetime / storage / scope

| Rule | Value |
|---|---|
| TTL | 45 seconds (`DEVICE_WS_TICKET_TTL_MS`) |
| Entropy | 32 random bytes |
| Persistence | `device_ws_tickets.ticket_hash` (SHA-256). Plaintext returned once. |
| Use | One-time (`consumed_at`) |
| Scope | device id, organization, location, device type, purpose, station (kitchen only) |
| Lookup | `app.lookup_device_ws_ticket_by_hash` SECURITY DEFINER + named bootstrap `lookupDeviceWsTicketByHash` |

Ticket plaintext is never logged. Pino redacts `ticket` and WS query `ticket` / leftover HMAC query keys.

## 4. Kitchen station binding

For `KITCHEN_DISPLAY`, authorized `stationId` is copied from the authenticated device `config` **at issue time**.

WebSocket connect does not accept station authority from query, body, or client `stationId`. The consumed ticket supplies `stationId`.

## 5. Token-display WS authorization

`TOKEN_DISPLAY` devices request purpose `TOKEN_DISPLAY_WS`. A kitchen ticket cannot authorize `/ws/token-display`. HTTP `GET /locations/:id/token-display` still uses HMAC **headers** (or staff cookie), never query HMAC.

## 6. Removal of HMAC query auth

`deviceHeaders()` reads headers only. Any WS/token-display request whose query contains `x-device-id`, `x-device-ts`, or `x-device-sign` is rejected.

Kitchen and token-display browsers now: HMAC POST ticket → WS `?ticket=&locationId=`.

## 7. R2 recovery starvation correction

`kitchen_provisionings` remains a **success-only** marker. Failures are not fake-provisioned.

`app.list_unprovisioned_kitchen_orders` now:

- takes worker `p_now` (testable FrozenClock)
- excludes rows whose `kitchen_provisioning_failures.next_retry_at` is in the future
- cursor-paginates `(confirmed_at, id)`

A paid order with a configuration error stays `CONFIRMED` + `SUCCEEDED` + token.

## 8. Recovery retry / backoff / pagination model

One worker pass:

1. Fetch page (50, cap 100)
2. Attempt each row
3. On success: provision + delete any failure row
4. On failure: upsert `kitchen_provisioning_failures` (attempt count, last attempt, next retry, error code)
5. Advance cursor
6. Stop at empty page, 6 pages, or 200 processed

Backoff: 30s × 2^(attempt−1), cap 30 minutes. Configuration errors such as `DEFAULT_STATION_REQUIRED` back off so newer orders proceed. No infinite worker loop. No audit spam on retry.

## 9. Recovery observability

`kitchen_provisioning_failures` persists:

- `order_id`
- `last_error_code` (domain code only; no stack / secrets)
- `last_attempt_at`
- `attempt_count`
- `next_retry_at`

## 10. R3 architecture documentation updates

Active source-of-truth docs now state the approved pipeline:

`PaymentFinalizationService` → `SUCCEEDED` + `CONFIRMED` + token + durable `OrderConfirmed` → `KitchenProvisioningService` → kitchen tasks.

`docs/implementation-context.md` is the first-read for future sessions.

## 11. Superseded Phase 0 decisions

Historical “create kitchen work inside finalization” and task vocabulary `NEW` / `ACCEPTED` / `PREPARING` / `READY` remain only as **superseded** Phase 0 text.

New [ADR 0018](docs/adr/0018-kitchen-provisioning-downstream.md). ADR 0013 consequences marked superseded.

Current task states: `QUEUED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`.  
Current fulfillment: `CONFIRMED` → `PREPARING` → `READY` (≥1 required task and all required completed).

## 12. R4 voice capability enforcement

Effective voice = `serverVoiceAnnouncementEnabled AND localOperatorVoiceToggle`.

`GET /locations/:locationId/token-display` now returns customer-safe `voiceAnnouncementEnabled` only — not the location settings object.

If the server flag is false, the TV checkbox is disabled (“Voice disabled by location”) and `selectNewReadyAnnouncements` is called with `voiceEnabled: false`. Hydrate/reconnect still does not re-announce.

## 13. R5 HMAC canonicalization review

Kitchen HMAC HTTP uses `request.rawBody ?? ""`, the same Phase 1 / order / payment mechanism.

WS upgrade is GET with an empty body. Ticket consume does not HMAC the upgrade.

Regression: signing the empty body while POSTing `{ purpose }` returns 401; signing the raw JSON succeeds.

## 14. Realtime V1 limitation

Accepted and documented in `docs/realtime-architecture.md`, `docs/architecture.md`, ADR 0018, and `docs/implementation-context.md`.

The in-process hub lives in the API process. Worker provisioning may not push immediately. Durable state + KDS GET/poll/reconnect is correct. No Kafka/Redis/NATS. Kitchen inserts were **not** moved back into finalize.

## 15. Schema / migration changes

Migration `20260912140000_phase5_remediation`:

- `device_ws_tickets` (RLS FORCE, hashed ticket, purpose check)
- `kitchen_provisioning_failures` (RLS FORCE, success-marker is still only `kitchen_provisionings`)
- `app.lookup_device_ws_ticket_by_hash`
- replaced `app.list_unprovisioned_kitchen_orders` with paginated + `p_now` + retry filter

## 16. Tests added

`apps/api/test/phase5-remediation.test.ts` (9 tests):

- kitchen HMAC issues `KITCHEN_WS` ticket + station binding
- token-display purpose ticket
- invalid HMAC / revoked device / expired ticket / one-time reuse
- cross-purpose, cross-location, HMAC query rejected, Origin allowlist, staff cookie WS
- >100 oldest configuration failures; later valid order still provisioned; payment/token unchanged; failure observable; backoff respected; repaired MAIN later provisions; no duplicate tasks
- voice AND + hydrate no re-announce
- token-display GET has `voiceAnnouncementEnabled` and no sensitive settings
- HMAC rawBody mismatch 401
- active docs do not instruct a second finalize kitchen writer

Existing concurrency, RLS, payment, token, kitchen, and READY tests were not weakened.

## 17. Full test results

```text
Test Files  27 passed (27)
Tests       186 passed (186)
```

Previous approved baseline: 177/177.

## 18. PostgreSQL concurrency / regression

Phase 5 concurrency file still green (parallel READY / unique provisioning). Recovery uses the same `provisionOrder` + unique `(order_id, station_id)` + `kitchen_provisionings.order_id`. Starvation test re-sweeps after repair and asserts task count unchanged.

## 19. Security regression

- Device signing secret never appears in WS query after remediation.
- Query HMAC is explicitly rejected.
- Tickets are hashed, short-lived, purpose-scoped, one-time, location-bound.
- Revoked device cannot obtain or consume a ticket.
- Origin allowlist remains on kitchen WS.
- Token-display GET still forbids PII/amounts; now also omits internal location settings.
- Bootstrap lookups remain a closed named set (`lookupDeviceWsTicketByHash` added and asserted).
- Tenant modules still do not import `PrismaClient`.

## 20. Exact files changed

**API / schema**

- `apps/api/prisma/schema.prisma`
- `apps/api/prisma/migrations/20260912140000_phase5_remediation/migration.sql`
- `apps/api/src/modules/kitchen/ws-ticket-service.ts` (new)
- `apps/api/src/modules/kitchen/kitchen-routes.ts`
- `apps/api/src/modules/kitchen/token-display-service.ts`
- `apps/api/src/infrastructure/bootstrap.ts`
- `apps/api/src/infrastructure/kitchen-recovery.ts`
- `apps/api/src/infrastructure/rate-limit.ts`
- `apps/api/src/lib/logger.ts`
- `apps/api/test/phase5-remediation.test.ts` (new)
- `apps/api/test/prisma-boundary.test.ts`

**Shared / UI**

- `packages/shared/src/kitchen.ts`
- `packages/shared/src/index.ts`
- `apps/kitchen/src/App.tsx`
- `apps/token-display/src/App.tsx`
- `apps/token-display/src/api.ts`
- `apps/token-display/src/styles.css`

**Docs / ADR**

- `docs/implementation-context.md`
- `docs/adr/0018-kitchen-provisioning-downstream.md` (new)
- `docs/adr/0013-checkout-finalization-orchestrator.md`
- `docs/architecture.md`
- `docs/kitchen-architecture.md`
- `docs/domain-model.md`
- `docs/database-design.md`
- `docs/order-lifecycle.md`
- `docs/payment-architecture.md`
- `docs/realtime-architecture.md`
- `docs/security.md`

**Not changed:** `apps/api/src/modules/payment/finalization-service.ts`.

## 21. Explicit confirmation — no Phase 6

This remediation did **not** implement printing, receipt printing, KOT printer agents, print jobs, SMS, WhatsApp, email, Twilio, or Meta notification adapters.

STOP. Do not start Phase 6.
