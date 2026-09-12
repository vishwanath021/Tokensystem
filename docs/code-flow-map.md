# Code flow map

Developer lookup: **where is this method called from?** Not an architecture spec. Method names match current code. Kitchen tasks are **not** created inside `finalizeCapturedPayment` ([ADR 0018](./adr/0018-kitchen-provisioning-downstream.md)).

## Catalog / session

```text
Signed location QR (issueLocationQr)
  → POST /catalog-sessions (createCatalogSessionFromQr)
  → loadCatalogSession / authenticateDeviceRequest
  → loadPublishedCatalog
  → kiosk menu
```

Staff menu publish: `publishMenu` → `cloneDraftToPublished` → outbox `MenuPublished` → `fanoutMenuOutboxEvent`.

Availability overlay: `setItemAvailability` → catalog reads use `resolveCurrentAvailability` / `itemOperationallyAvailable`.

## Customer order

```text
Kiosk / mobile
  → createDraftOrder                    checkout-service.ts
  → setServiceMode / addDraftItem
    / updateDraftItem / removeDraftItem
  → priceDraftOrder                     pricing.ts  (via cart + repriceDraft)
  → placeOrder                          DRAFT → AWAITING_PAYMENT
  → no payment, no token, no kitchen
```

Customer identity: `loadOrderAccess` (`x-order-access`) plus kiosk HMAC or catalog session.

## Payment

```text
POST /orders/:id/payments
  → createOrderPaymentHandlingRace
  → createOrderPayment                  payment-service.ts
  → MockUpiPaymentProvider.createPayment | CASH pending

UPI success
  → POST /webhooks/payments/:publicId
  → upsertWebhookInbox
  → applyRecordedWebhook
  → finalizeCapturedPayment             finalization-service.ts

Cash
  → confirmCashPayment                  cash-service.ts
  → finalizeCapturedPayment

Missed webhook
  → worker tick
  → sweepPaymentReconciliation
  → reconcilePendingPayments
  → finalizeCapturedPayment
```

`finalizeCapturedPayment` (lock order then payments):

1. `SUCCEEDED` (or duplicate / mismatch paths)
2. `Order.confirm` → `CONFIRMED`
3. `allocateToken`
4. Outbox `OrderConfirmed`
5. **Does not** insert kitchen tasks

Unpaid timeout: `sweepPaymentExpiry` → `expireUnpaidOrder` / `expireStaleUpiAttempt`.

Customer poll: `getCustomerOrderWithPayment`.

## Real PSP (Razorpay)

```text
createOrderPayment
  → TX1 reserve CREATED / IN_FLIGHT
  → RazorpayPaymentProvider.createPayment   Orders API; no DB lock
  → TX2 ATTACHED + checkout
  → timeout → UNCERTAIN (not paid); retry looks up receipt before another POST
  → frontend Razorpay checkout (UX only)

Razorpay webhook
  → POST /webhooks/payments/razorpay/:publicId
  → webhook_secret_ref only (not API key secret)
  → verifyWebhook (raw body + X-Razorpay-Signature)
  → normalizeWebhook                        captured evidence required; order.paid alone is not paid
  → webhook inbox
  → applyRecordedWebhook                    exactly one payment match
  → finalizeCapturedPayment

Missed webhook
  → TX1 list candidate ids
  → queryPaymentStatus                      no tenant TX
  → TX2 re-read + finalizeCapturedPayment
```

Browser checkout success never confirms the order. UNCERTAIN never means paid. Test/live keys must match provider_accounts.environment.

## Kitchen

```text
OrderConfirmed outbox
  → worker processClaimedEvents
  → handleKitchenOutboxEvent
  → provisionOrder                      provisioning-service.ts
  → resolveStations                     catalogKey; MAIN fallback
  → kitchen_tasks QUEUED
  → kitchen_provisionings marker

KDS Start
  → startKitchenTask                    task-service.ts
  → recalculateKitchenOrderState        CONFIRMED → PREPARING

KDS Complete
  → completeKitchenTask
  → recalculateKitchenOrderState        PREPARING → READY
      READY = ≥1 required task AND all required COMPLETED
```

Locks: `lockOrderThenKitchenTasks` (order first, then tasks). Same order for provision, start, complete, READY.

Missed / failed provision:

```text
worker tick
  → recoverUnprovisionedKitchenOrders   kitchen-recovery.ts
  → list_unprovisioned_kitchen_orders   cursor + next_retry_at
  → provisionOrder
```

Admin: `createStation` / `createRoute` / `assignDeviceStation`.

## Realtime

```text
Kitchen or menu mutation (API process)
  → tenant transaction + appendOutbox
  → commit
  → fanoutKitchenOutboxEvent / fanoutMenuOutboxEvent
  → in-process hub
  → KDS / token display / menu sockets
```

Worker provision does **not** push through the API hub. Clients: authoritative GET + poll + reconnect resync.

Device WS (browsers):

```text
HMAC POST /devices/me/ws-ticket
  → issueDeviceWsTicket
  → WS /ws/kitchen | /ws/token-display ?ticket=&locationId=
  → consumeDeviceWsTicket
  → authorizeKitchenSocket / authorizeTokenDisplay
```

Staff WS may use the session cookie. HMAC query auth is rejected. Token board data: `getTokenDisplay`.

Voice: `effectiveVoiceEnabled` (server flag AND local toggle) → `selectNewReadyAnnouncements` (no hydrate repeat).

## Auth / tenant

```text
Staff login     loginStaff → loadStaffFromSession → canAccessLocation / requirePermission
Device HTTP     authenticateDeviceRequest (HMAC + replay) → requireDeviceType
Pairing         createPairingCode → redeemPairingCode
Tenant writes   withTenantTransaction / createTenantRunner   SET LOCAL RLS
Bootstrap       createBootstrapLookups   named SECURITY DEFINER only
```

## Worker tick (`apps/api/src/worker.ts`)

```text
claimOutboxEvents → processClaimedEvents (handleKitchenOutboxEvent)
cleanupExpiredReplays / catalog sessions / drafts
sweepPaymentExpiry
sweepPaymentReconciliation
recoverUnprovisionedKitchenOrders
```

API process is `apps/api/src/index.ts` → `buildApp`.

## Printing

```text
OrderConfirmed
  → createReceiptJobs                   print-job-service.ts
  → print_jobs PENDING (generation 1)
  → printer agent claim                 SKIP LOCKED + 90s lease; claim does not increment attempt_count
  → renderer (MOCK / ESC/POS)
  → POST success / failure
  → failure ack increments attempt_count
  → RENDER_ERROR retries 3 times, then FAILED_PERMANENT
  → PRINTED | RETRY_WAIT | FAILED_PERMANENT
  → V1 printers: MOCK only (NETWORK rejected)

KitchenTasksProvisioned
  → createKotJobs
  → station printer_routes
  → printer agent

Staff reprint
  → reprintPrintJob                     new generation; historical row unchanged
```

Missing route or disabled capability: skip job; paid/kitchen state unchanged.
Physical exactly-once is not guaranteed if the printer prints before ack.

## Notifications

```text
Optional PATCH /orders/:id/contact      order-access; before READY/terminal

OrderConfirmed
  → createOrderConfirmedNotifications   opt-in + location channel flags
  → DIGITAL_RECEIPT | ORDER_CONFIRMED

OrderReady
  → createReadyNotifications
  → notification worker claim
  → MockSmsProvider / MockWhatsAppProvider
  → SENT | RETRY_WAIT | FAILED
```

Notification/print failure never mutates order, payment, token, or kitchen.
