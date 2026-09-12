# Architecture

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [ADR 0001](./adr/0001-modular-monolith.md), [ADR 0010](./adr/0010-monorepo-layout.md), [ADR 0013](./adr/0013-checkout-finalization-orchestrator.md)

## 1. Shape

TokenSystem is a **modular monolith**.

- One deployable API process (`apps/api`)
- One PostgreSQL database
- Several thin frontend apps that talk only to the API
- An **application layer** that orchestrates use cases
- Domain modules with explicit public functions and **no recursive imports**
- Ports/adapters for payments, printers, and notifications

This is not microservices. Modules share a database and a process. They do not share unrestricted internal tables or bypass each other's write rules.

```mermaid
flowchart TB
  subgraph clients [Clients]
    Kiosk[Kiosk]
    Mobile[Customer mobile]
    Cashier[Cashier]
    KitchenUI[Kitchen KDS]
    TokenTV[Token display]
    Admin[Admin]
    Agent[Printer agent]
  end

  subgraph api [apps/api]
    HTTP[HTTP + WebSocket adapters]
    subgraph app [Application layer]
      Checkout[CheckoutService]
      Finalize[PaymentFinalizationService]
      Expiry[OrderExpiryService]
      Recon[PaymentReconciliationWorker]
    end
    subgraph domain [Domain modules]
      Tenant[Tenant]
      IAM[Identity]
      Dev[Device]
      Menu[Menu]
      Ord[Ordering]
      Pay[Payment]
      Tok[Token]
      Kit[Kitchen]
      Prn[Printing]
      Ntf[Notification]
      Aud[Audit]
      Rep[Reporting]
    end
    Outbox[(outbox_events)]
    Dispatcher[Outbox worker SKIP LOCKED]
  end

  subgraph adapters [Adapters — outside domain]
    PSP[PaymentProvider: Mock / Razorpay / Cashfree]
    NotifyAd[NotificationProvider]
    PrintAd[PrintAdapter / agent]
  end

  PG[(PostgreSQL + RLS)]
  WS[Realtime gateway]

  clients --> HTTP
  HTTP --> Checkout
  HTTP --> Finalize
  HTTP --> Menu
  HTTP --> Kit
  HTTP --> IAM
  Checkout --> Ord
  Checkout --> Pay
  Checkout --> Menu
  Checkout --> Tenant
  Checkout --> Aud
  Finalize --> Pay
  Finalize --> Ord
  Finalize --> Tok
  Finalize --> Kit
  Finalize --> Prn
  Finalize --> Aud
  Finalize --> Outbox
  Pay -.->|port only| PSP
  Ntf -.->|port only| NotifyAd
  Dispatcher --> WS
  Dispatcher --> Ntf
  Dispatcher --> PrintAd
  Dispatcher --> Rep
  api --> PG
```

**Customer Display is not a domain module.** It is a read model + websocket topic over tokens and orders.

**Superseded by Phase 4/5 implementation decision / [ADR 0018](./adr/0018-kitchen-provisioning-downstream.md):** `PaymentFinalizationService` does **not** create kitchen tasks. It writes durable `OrderConfirmed`. `KitchenProvisioningService` is the kitchen writer. The outbox row is not itself an insert; the kitchen outbox **handler** calls `provisionOrder`. Do not implement a second kitchen writer inside finalize.

## 2. Why a modular monolith

| Need | Microservice? | Modular monolith |
|---|---|---|
| One location, many devices, one token clock | Distributed saga | Single transaction |
| Payment + token + kitchen atomically recorded | Cross-service 2PC | One DB transaction + outbox |
| Early team, early tenants | Ops tax | One process, one compose file |
| Later scale of a hot module | Possible later | Extract only if measured |

Kafka, Kubernetes, and per-module databases are deferred. The module map and ports exist so extraction is possible without rewriting the domain.

## 3. Runtime pieces

| Piece | Responsibility |
|---|---|
| `apps/api` | HTTP, webhooks, websocket hub, application services, domain modules, outbox worker |
| `apps/kiosk` | Tablet UI. Device-authenticated. Uses `orderAccessToken` for the open ticket. No pricing/token/payment authority. |
| `apps/cashier` | Counter UI. Staff-authenticated. Cash confirm, privileged search, exceptions. |
| `apps/kitchen` | KDS UI. Device + optional staff. Mutates **tasks**, not order enums. |
| `apps/token-display` | Read-only ready-token board. Device-authenticated. |
| `apps/admin` | Menu, staff, devices, capabilities, reports. Staff-authenticated. |
| Customer mobile | Same ordering frontend, `channel=CUSTOMER_MOBILE`, location QR capability. Same `orderAccessToken` model. |
| Printer agent | On-LAN device that **claims** `print_jobs` and talks ESC/POS. |
| PostgreSQL | System of record + RLS |
| Docker Compose | Local and first-production topology |

## 4. Application layer (authoritative coordinators)

These are **not** domain aggregates. They open transactions and call domain modules.

| Service | Commands |
|---|---|
| `CheckoutService` | `createDraft`, `placeOrder` (idempotent). Creates order `AWAITING_PAYMENT` + one live payment attempt. After commit, may call `PaymentProvider.createPayment` and store provider refs. Returns `orderAccessToken`. |
| `PaymentFinalizationService` | **`finalizeCapturedPayment(paymentId)`** — the only writer that marks a capture succeeded, confirms the order, allocates the token, and writes durable `OrderConfirmed`. Used by webhook, reconciliation poll, and cashier cash confirm. **Does not** insert kitchen tasks ([ADR 0018](./adr/0018-kitchen-provisioning-downstream.md)). |
| `KitchenProvisioningService` | **`provisionOrder`** — idempotent downstream kitchen writer. Consumes `OrderConfirmed`. Failure cannot roll back payment/token. |
| `OrderExpiryService` | Expires unpaid drafts / awaiting-payment orders. Uses the same row locks as finalize. |
| `PaymentReconciliationWorker` | **Required.** Polls provider for `PENDING` digital payments older than a threshold. On capture, calls `finalizeCapturedPayment`. |

Domain modules never import these services.

### Authoritative finalize transaction

`finalizeCapturedPayment` (single DB transaction):

1. `SET LOCAL app.organization_id` from the payment’s org (after auth/account resolution).
2. Lock order (`SELECT … FOR UPDATE`).
3. Lock payments for that order (`SELECT … FOR UPDATE`).
4. Verify capture (already verified by caller for webhooks; cash has cashier actor).
5. `Payment.markSucceeded` **or** record `DOUBLE_CAPTURE` if a success already exists.
6. If order needs fulfillment: reopen if `EXPIRED`/`CANCELLED` and never confirmed.
7. `Token.allocate` (no-op if token already exists for this order).
8. `Order.confirm` (no-op if already `CONFIRMED+`).
9. **Superseded by Phase 4/5:** do **not** call `Kitchen.createRequiredTasks` here.
10. **Phase 6 / not implemented:** do not enqueue print jobs in V1 kitchen.
11. `Outbox.append` including durable `OrderConfirmed`.
12. `Audit.append` (`PAYMENT_FINALIZED` and `UNEXPIRE_ON_CAPTURE` when reopened).
13. Commit.

`KitchenProvisioningService` runs **after** commit from the `OrderConfirmed` handler (and a bounded recovery sweep). Physical print I/O, SMS/WhatsApp are Phase 6 and are not implemented. WebSocket fanout is a hint only.

**V1 realtime limitation (accepted):** the WS hub is API-process-local. Worker provisioning may not push immediately. Durable state + KDS GET/poll/reconnect is correct. Do not add Kafka/Redis/NATS. Do not move kitchen inserts back into finalize to get a push.

See [order-lifecycle.md](./order-lifecycle.md) and [payment-architecture.md](./payment-architecture.md).

## 5. Domain module catalog

| Candidate | Verdict | Notes |
|---|---|---|
| Tenant | **Module** | Org, restaurant, location, capabilities, **provider_accounts** |
| Identity/Access | **Module** | Users, sessions, RBAC, `canAccessLocation` |
| Device | **Module** | Registry, encrypted HMAC signing key, pairing, heartbeat |
| Menu | **Module** | Catalog, schedules, availability, prices |
| Ordering | **Module** | Order aggregate and legal transitions. Does **not** allocate tokens or mark payments succeeded. |
| Payment | **Module** | Payment/refund aggregates + `PaymentProvider` port. Does **not** confirm orders. |
| Token | **Module** | Sequences + allocation. Called only by `PaymentFinalizationService`. |
| Kitchen | **Module** | Stations, routing, `provisionOrder` (downstream of `OrderConfirmed`), task commands (`QUEUED`/`IN_PROGRESS`/`COMPLETED`/`CANCELLED`), READY aggregation. |
| Printing | **Module** | Printers, jobs, enqueue. Adapter I/O is a worker. |
| Notification | **Module** | `NotificationProvider` port + jobs. Never blocks finalize. |
| Customer Display | **Not a module** | Query + `location:{id}:token-display` topic |
| Reporting | **Thin read module** | No operational writes |
| Audit | **Module** | Append-only |
| Realtime | **Infrastructure** | Gateway; not durable state |
| Config / capabilities | **Owned by Tenant** | Includes `providerAccountId` |

### NotificationProvider (M1)

```typescript
// DOCUMENTATION SKETCH — not application source
interface NotificationProvider {
  readonly name: string;
  send(input: {
    notificationId: string;
    channel: 'SMS' | 'WHATSAPP' | 'PUSH' | 'EMAIL';
    destination: string;
    template: 'ORDER_TOKEN' | 'ORDER_READY';
    payload: Record<string, string>;
    idempotencyKey: string;
  }): Promise<{ ok: true; providerMessageId?: string } | { ok: false; retryable: boolean; error: string }>;
}
```

Finalize **enqueues** a `notifications` row (idempotency key `token:{orderId}` / `ready:{orderId}`). The outbox worker calls `send`. Missing phone → `SKIPPED`. Failure never rolls back the order.

## 6. Dependency direction (no cycles)

```text
HTTP / WebSocket adapters
    → Identity, Device, Tenant
    → CheckoutService, PaymentFinalizationService, OrderExpiryService
    → Menu, Kitchen (task commands), Reporting

CheckoutService              → Ordering, Payment, Menu, Tenant, Audit
PaymentFinalizationService   → Payment, Ordering, Token, Audit, Outbox
KitchenProvisioningService   → Kitchen, Audit, Outbox
OrderExpiryService           → Ordering, Payment, Audit
PaymentReconciliationWorker  → PaymentProvider port, PaymentFinalizationService

Ordering  → Menu (read), Tenant (capabilities / timezone), Audit
            does NOT import Payment, Token, Kitchen, Printing

Payment   → PaymentProvider port, Audit
            does NOT import Ordering, Token, Kitchen

Token     → (tables only)
Kitchen   → Menu/catalogKey routing read at provision, Audit
            does NOT import Ordering or Payment
Printing  → (enqueue only in-process; adapters in worker)
Notification → NotificationProvider port
```

Forbidden:

- Payment importing Ordering or vice versa
- Kitchen inserting tasks from an outbox handler
- Frontend-authoritative prices, tokens, or payment success
- Client-supplied `organizationId` / `locationId` as tenancy authority
- Domain modules importing application services
- Adapters calling each other

```mermaid
flowchart BT
  UI[Frontend apps]
  HTTP[HTTP / WS adapters]
  App[Application services]
  Dom[Domain modules]
  Ports[Ports]
  Infra[Prisma / RLS / Outbox / Adapters]

  UI --> HTTP
  HTTP --> App
  App --> Dom
  Dom --> Ports
  Infra --> Ports
  App --> Infra
```

## 7. Request path

1. Transport authenticates (device HMAC, staff session, signed QR capability, or webhook signature + provider account).
2. Tenant context is bound from the credential. Staff location access uses `canAccessLocation`.
3. `SET LOCAL app.organization_id` for the transaction (RLS).
4. Zod validates the command.
5. Application service opens a DB transaction and calls domain functions.
6. Outbox rows are written in the same transaction.
7. Commit.
8. Outbox worker claims rows (`FOR UPDATE SKIP LOCKED`) and fans out realtime / notify / print I/O.

`PaymentProvider.createPayment` runs **after** the place-order commit (network I/O). Provider ids are stored in a follow-up transaction. Finalize never depends on the client.

## 8. Eventing

See [ADR 0004](./adr/0004-transactional-outbox.md).

- `outbox_events` in the business transaction
- Worker claims with `SKIP LOCKED`
- At-least-once delivery
- Handlers are idempotent
- Kitchen task **insert** is not a handler

Broker (Redis Streams / Rabbit / Kafka) may replace the dispatcher later behind the same event types.

## 9. Frontends are adapters

| App | Auth | Can write |
|---|---|---|
| Kiosk | Device HMAC | Draft, place, start/poll payment for **its** `orderAccessToken` |
| Customer mobile | Short-lived location capability + `orderAccessToken` | Same, channel `CUSTOMER_MOBILE` |
| Cashier | Staff session + `canAccessLocation` | Cash confirm, cancel/refund (permissioned), reprint, **search** |
| Kitchen | Device HMAC + optional staff | Task accept / ready / bump |
| Token display | Device HMAC | None |
| Admin | Staff session | Menu, users, devices, capabilities |

There is **no** `GET /devices/me/latest-order`. Shared tablets must not reveal the previous customer’s ticket.

## 10. Configuration

One capabilities model per location via `LocationCapabilities`. `location_settings.provider_account_id` selects the UPI merchant account. Environment variables are platform secrets/URLs, not restaurant feature flags.

V1 RBAC uses **system roles** (OWNER, MANAGER, CASHIER, KITCHEN, VIEWER) with a static permission map in code. Permission tables may come later; do not block Phase 1 on a generic ACL editor.

## 11. Evolution path

| If this happens | Then |
|---|---|
| Second API replica | Redis pub/sub for WS; outbox claim already safe |
| Print agent on-prem | Already HTTP/WS to jobs |
| Kitchen load dwarfs ordering | Extract Kitchen tables; keep events |
| Multi-region | Still one logical tenant model |
