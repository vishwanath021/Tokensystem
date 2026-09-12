# Phase 5 remediation validation

Adversarial inspection of the remediation implementation (not the original Phase 5 design, which remains accepted).

Inspected: `ws-ticket-service.ts`, `kitchen-routes.ts`, kitchen/token-display clients, `kitchen-recovery.ts`, migration `20260912140000_phase5_remediation`, `token-display-service.ts`, token-display UI, HMAC `request.rawBody` path, `PaymentFinalizationService`, architecture docs / ADR 0018, `phase5-remediation.test.ts`.

---

## Verdicts

| Item | Verdict | Evidence |
|---|---|---|
| R1 | **PASS** | HMAC query rejected; tickets issued over HMAC HTTP; hashed, 45s, one-time, purpose/location/station bound |
| R2 | **PASS** | Cursor pagination + backoff table; >100 starvation test provisions the later valid order |
| R3 | **PASS** | Active docs + `implementation-context.md` name downstream provisioning; superseded banners on Phase 0 text |
| R4 | **PASS** | Server flag AND local toggle; checkbox disabled when server false; hydrate still silent |
| R5 | **PASS** | Kitchen HMAC uses `request.rawBody ?? ""`; WS GET empty body documented; mismatch 401 |
| R6 | **PASS** | Documented; no Redis/Kafka/NATS; finalize still does not insert kitchen tasks |

---

## R1 — WebSocket tickets

**PASS**

- `POST /devices/me/ws-ticket` requires Phase 1 HMAC headers. Invalid signature → 401. Revoked device → 401.
- Ticket stored as `ticket_hash` only. Purpose check in SQL (`KITCHEN_WS` / `TOKEN_DISPLAY_WS`).
- Consume: lookup by hash → expiry / consumed / purpose / location / device ACTIVE → `updateMany` consumed_at. Reuse → 401.
- Kitchen ticket on token-display socket → 403. Reverse → 403.
- Location A ticket on location B → 403. Station comes from ticket (`devices.config.stationId` at issue), not from WS query.
- Raw `x-device-id` / `x-device-ts` / `x-device-sign` query → 401 “Device HMAC query authentication is not accepted”.
- Staff cookie WS still works. Disallowed Origin still 403.
- Clients (`apps/kitchen`, `apps/token-display`) request a ticket then open WS with only `ticket` + `locationId`.
- Logger redacts ticket values and those query keys.

No second permanent device credential was added.

## R2 — Recovery starvation

**PASS**

- `list_unprovisioned_kitchen_orders` pages by `(confirmed_at, id)` and skips `next_retry_at > p_now`.
- Worker pass: page 50 / max 6 pages / max 200 processed. Not an infinite loop.
- Failures write `kitchen_provisioning_failures`; they do **not** insert `kitchen_provisionings`.
- Test inserts 101 sibling-location orders (MAIN deactivated) plus one later valid primary-location order. Sweep provisions the valid order; failed row stays unprovisioned; payment `SUCCEEDED` and token unchanged; `last_error_code = DEFAULT_STATION_REQUIRED`. Immediate second sweep does not increment `attempt_count`. After MAIN restore + clock past backoff, the failed order provisions. Second sweep does not duplicate tasks.

Paid order is never marked failed. Token is not removed.

## R3 — Architecture documentation

**PASS**

Active docs state:

1. `PaymentFinalizationService` is the only paid-order finalizer
2. It does not create kitchen tasks
3. It writes `OrderConfirmed` transactionally
4. `KitchenProvisioningService` consumes that event
5. Provisioning failure cannot roll back payment/token
6. Provisioning is idempotent and independently recoverable
7. Task states QUEUED / IN_PROGRESS / COMPLETED / CANCELLED
8. Fulfillment CONFIRMED → PREPARING → READY
9. READY = ≥1 required and all required completed
10. This supersedes finalize-creates-kitchen-work

Historical ADR 0013 kitchen-in-finalize consequence is marked superseded. ADR 0018 is the current decision. A test walks `docs/` and fails if an unmarked “finalize is the kitchen writer” instruction remains in an active (non-historical-ADR) file.

## R4 — Voice capability

**PASS**

- GET token-display returns `voiceAnnouncementEnabled` and not `cashEnabled` / `providerAccountId` / `secretRef` / other settings.
- UI: `Boolean(display.voiceAnnouncementEnabled) && voiceEnabled`. Server false → checkbox disabled, no speech.
- `effectiveVoiceEnabled(true, true)` may announce a newly READY token; hydrate/reconnect still uses `hydrateOnly` and does not re-announce.

## R5 — HMAC canonicalization

**PASS**

`authenticateOptionalDevice` hashes `request.rawBody ?? ""`. Same helper as order/payment. No kitchen-specific canonical string.

WS upgrade is GET with empty body; documented in `ws-ticket-service.ts`, `docs/security.md`, and `docs/realtime-architecture.md`.

Regression: POST ticket signed over `""` with a JSON body → 401; signed over `JSON.stringify({ purpose })` → 200.

## R6 — Realtime V1 limitation

**PASS**

Documented as accepted. No new infrastructure. `finalizeCapturedPayment` still has no kitchen inserts (grep of `finalization-service.ts` is empty for kitchen task APIs).

---

## Required probes

| Probe | Result |
|---|---|
| Device HMAC signature accepted through WS query | **Denied** |
| Short-lived ticket scoped (purpose / location / station) | **Yes** |
| Wrong purpose / location / station reuse | **Denied** |
| Expired ticket / revoked device | **Denied** |
| Origin validation remains | **Yes** |
| Recovery permanently blocked by oldest failed 100 | **No** — pagination + backoff; >100 tested |
| Paid provisioning failure mutates payment/token | **No** |
| Repaired configuration can later provision | **Yes** |
| Duplicate tasks from recovery | **No** |
| Active docs instruct finalizer to create kitchen tasks | **No** (superseded only) |
| Active docs use current task-state terminology | **Yes** |
| Server voice flag overrides client toggle | **Yes** |
| Anti-repeat voice logic remains | **Yes** |
| HTTP HMAC uses shared raw-body semantics | **Yes** |
| `PaymentFinalizationService` unchanged as payment finalizer | **Yes** |
| Phase 6 implementation | **None** |

---

## NEW CRITICAL / HIGH findings

| ID | Severity | Finding |
|---|---|---|
| — | — | None that reopen unpaid kitchen work, READY invariants, HMAC query auth, recovery starvation, or a second finalize kitchen writer |

Residual (not HIGH):

- The one-time ticket still travels in the WS URL by design (45s, hashed at rest, consumed). Reverse-proxy access logs may see it until TTL/consume. App logger redacts it.
- Live `OrderConfirmed` handler does not write `kitchen_provisioning_failures`; the sweep does. Outbox `markOutboxFailed` still advances the batch. Acceptable V1.

No Phase 6 printers, print jobs, SMS, WhatsApp, email, Twilio, or Meta adapters were added.

PHASE 5 REMEDIATION STATUS: READY FOR EXTERNAL REVIEW
