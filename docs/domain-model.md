# Domain Model

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [database-design.md](./database-design.md), [architecture.md](./architecture.md)

## 1. Ubiquitous language

| Term | Meaning |
|---|---|
| Organization | Tenant. Billing and root isolation boundary. |
| Restaurant | Brand under an organization. Optional grouping; a small owner may have one restaurant and one location. |
| Location | Operating outlet. Token clock, menu schedule, devices, kitchen, and day's orders live here. |
| Channel | Capture path of an order. |
| Cart / Draft order | Unpaid, untrusted selection. May expire. |
| Order | Server-owned commercial document. |
| Order number | Public business id, not a UUID. |
| Token | Short public waiting number. |
| Payment | Attempt or success to settle an order. An order may have more than one attempt. |
| Kitchen task | Work for one station derived from one order. |
| Print job | Durable instruction to produce a receipt or KOT. |
| Device | Registered physical or browser endpoint. |
| Capability | Location feature switch with structured config. |
| Actor | Staff user, device, system, or provider webhook. |

## 2. Tenancy hierarchy

```text
Organization          ABC Foods Pvt Ltd
  └── Restaurant      Sri Sai Tiffins
        └── Location  Madhapur
        └── Location  Kukatpally
  └── Restaurant      ABC Biryani
        └── Location  Gachibowli
```

Rationale:

- **Organization** is the SaaS tenant (contracts, owners, billing, data-isolation root).
- **Restaurant** is the brand customers recognize. Shared brand menu *templates* may live here later; V1 can copy or assign catalogs per location.
- **Location** is where money, tokens, printers, and food actually happen.

A user belongs to an organization and is granted roles at organization, restaurant, and/or location scope.

Every tenant-owned record stores `organization_id` (and `location_id` when operational). Enforcement uses the authenticated context, not client-supplied IDs. See [multi-tenancy.md](./multi-tenancy.md) and [ADR 0002](./adr/0002-organization-restaurant-location.md).

## 3. Bounded contexts

```mermaid
flowchart LR
  subgraph tenant [Tenant]
    Org[Organization]
    Rest[Restaurant]
    Loc[Location]
    Caps[Capabilities]
  end

  subgraph catalog [Menu]
    Menu[Menu]
    Item[Item]
    Avail[Availability]
  end

  subgraph commerce [Commerce]
    Order[Order]
    Pay[Payment]
    Tok[Token]
  end

  subgraph fulfillment [Fulfillment]
    Task[KitchenTask]
    Print[PrintJob]
    Note[Notification]
  end

  subgraph access [Access]
    User[User]
    Dev[Device]
    Role[Role]
  end

  Loc --> Caps
  Loc --> Menu
  Loc --> Order
  Order --> Pay
  Order --> Tok
  Order --> Task
  Order --> Print
```

Contexts communicate with commands and events, not by reaching into another aggregate's tables.

**Application orchestrators** (`CheckoutService`, `PaymentFinalizationService`) sit above these contexts. They are not aggregates. Paid-order consistency is their transaction, not a circular domain import.

## 4. Aggregates and consistency

### Tenant

| Aggregate | Root | Invariants |
|---|---|---|
| Organization | `organization` | Unique slug; active/suspended |
| Restaurant | `restaurant` | Belongs to one organization |
| Location | `location` | Belongs to one restaurant; has timezone, capabilities, optional `provider_account_id` |
| Provider account | `provider_account` | Org (or location) merchant; `secret_ref` only |

### Access

| Aggregate | Root | Invariants |
|---|---|---|
| User | `user` | Unique email per organization (or platform-unique later) |
| Role assignment | `user_role` | Role + scope (ORG / RESTAURANT / LOCATION) |
| Device | `device` | Encrypted HMAC signing key (`credential_key_ciphertext`); type + location; revoked independently |

### Menu

| Aggregate | Root | Invariants |
|---|---|---|
| Menu | `menu` | Assigned to one location in V1 (brand templates later) |
| Menu item | `menu_item` | Belongs to menu; may have variants; price in paise |
| Modifier group | `modifier_group` | min/max selections |
| Availability | `item_availability` + schedules | Effective availability is computed, not only a boolean column |

**Effective availability** = item not hidden AND not sold out AND current location time is inside an active schedule (if any) AND category/menu is active.

Price resolution: location override if present, else item/variant default. Tax snapshot is copied onto the order line at placement so later menu edits do not rewrite history.

### Ordering

| Aggregate | Root | Invariants |
|---|---|---|
| Order | `order` | Channel legal for location; totals match lines; state transitions only via the state machine; tenant from context |

Draft orders may be modeled as `order.status = DRAFT` or a short-lived `cart` table. **Recommendation:** one `orders` table with `DRAFT` and a server-generated id. Simpler recovery when the customer returns from UPI. Carts older than a configured TTL are expired by a job and never allocated a token.

Placement computes:

- unit prices from Menu
- tax from location tax rules
- fulfillment type (DINE_IN / TAKEAWAY)
- payment method eligibility from capabilities

The client may send SKUs and quantities. The server rejects stale prices.

### Payment

| Aggregate | Root | Invariants |
|---|---|---|
| Payment | `payment` | One logical payment intent per attempt; provider references unique; terminal states idempotent |
| Refund | `refund` | Cannot exceed captured amount; audited |

Order does not import provider SDKs. Checkout asks Payment to create a live attempt. Only `PaymentFinalizationService` asks Payment to `markSucceeded` / `recordDuplicateCapture` and asks Ordering to `confirm` / `reopenOnCapture`.

### Token

| Aggregate | Root | Invariants |
|---|---|---|
| Token sequence | `(location_id, sequence_date)` | Monotonic per location-day (or configured period) |
| Token | `token` | Unique `(location_id, sequence_period, token_number)`; allocated only once per order |

Token is **not** the order primary key. Allocation happens only when payment is confirmed. See [token-design.md](./token-design.md).

### Kitchen

| Aggregate | Root | Invariants |
|---|---|---|
| Kitchen station | `kitchen_station` | Unique code per location |
| Kitchen task | `kitchen_task` | Belongs to one order and one station; created **only** by `KitchenProvisioningService` downstream of `OrderConfirmed`. **Superseded by Phase 4/5:** not created inside finalize. |

Order readiness is a **projection** of task states. `READY` requires `count(required) >= 1` and all required fulfilled. `CANCELLED` ≠ `COMPLETED`.

### Printing / Notification

| Aggregate | Root | Invariants |
|---|---|---|
| Printer | `printer` | Location-scoped; kind (RECEIPT, KOT, BOTH) |
| Print job | `print_job` | Idempotency key; terminal success/fail; reprint is a new job linked to original |
| Notification | `notification` | Optional destination; never required for order success |

### Reporting and audit

Reporting does not own operational writes.

Audit is append-only. It records who, what, before/after (where safe), and why.

## 5. Ordering channels

| Channel | V1 | Actor | Notes |
|---|---|---|---|
| `KIOSK` | Yes | Device | Default anonymous |
| `CUSTOMER_MOBILE` | Yes | Public location ordering session | Same domain rules |
| `CASHIER` | Yes | Staff | May collect optional customer phone; can also place and confirm cash immediately |
| `TABLE_QR` | Later | Public + table id | Needs table aggregate |
| `WAITER` | Later | Staff | Needs table / service period |
| `API` | Later | API key | Partner/integrator |
| `DELIVERY` | Later | Staff or partner | Address, slot, rider — out of MVP |
| `THIRD_PARTY` | Later | Adapter | Swiggy/Zomato ingest |

Channel is stored on the order. It never selects a different price engine in V1 unless location has channel-specific pricing later (explicit capability).

## 6. Identity of a transaction

Customers do not have a required identity.

| Identifier | Audience | Example |
|---|---|---|
| `orders.id` | Internal UUID | `9f2c…` |
| `orders.order_number` | Staff, receipts, support | `ORD-20260830-00152` |
| `tokens.token_number` | Customer, TV, kitchen shout | `57` |
| `payments.id` | Internal UUID | `c81a…` |
| `payments.provider_payment_id` | Provider reconciliation | Razorpay `pay_…` |

Optional `customers` row is created only if a phone/name is provided. Orders can point to `customer_id` null.

## 7. Money and tax

- All money is **integer paise** (`BIGINT`). ₹1.50 = `150`.
- No floating point in domain or database money columns.
- Order lines store **unit_price_paise**, **quantity**, **line_tax_paise**, **line_total_paise** as snapshots.
- Location defines tax inclusive vs exclusive. V1 default: **tax inclusive** display, tax breakup on lines.
- Rounding: half-up to paise **per line**; order totals are sums of lines; remainder on last line if needed. Never JS `number`.
- Currency is `INR` on the location. Multi-currency is out of scope.

See [ADR 0006](./adr/0006-money-as-integer-paise.md).

## 8. Time

- Persist all instants as `timestamptz` (UTC).
- Each location has an IANA timezone (`Asia/Kolkata` for almost all V1 tenants).
- "Today" for tokens, menus, and reports is **the location's local calendar date**.
- Menu schedules are stored as local times + weekdays in the location timezone, not as UTC clock hours.

## 9. Domain events

Canonical event names (payloads always include `organizationId`, `locationId`, `occurredAt`, `eventId`):

| Event | Emitted when |
|---|---|
| `OrderCreated` | Draft/placed order row exists |
| `OrderPlacementRequested` | Customer submits cart (optional if merged with create) |
| `PaymentInitiated` | Provider session or cash pending created |
| `PaymentConfirmed` | Server accepted success (webhook or cashier) |
| `PaymentFailed` | Provider or expiry said no |
| `OrderConfirmed` | Paid + token allocated. Kitchen tasks are provisioned **downstream** of this durable event. |
| `TokenAllocated` | Token number assigned |
| `KitchenTasksCreated` | Tasks materialized |
| `OrderAccepted` | First kitchen accept (or explicit) |
| `OrderPreparing` | Work started |
| `OrderPartiallyReady` | Subset of stations ready |
| `OrderReady` | All required stations ready |
| `OrderCompleted` | Collected / closed |
| `OrderCancelled` | Cancelled per policy |
| `OrderRefunded` | Refund recorded |
| `ItemAvailabilityChanged` | Sold-out / hidden / back in stock |
| `MenuPublished` | Catalog version visible to devices |
| `PrintRequested` | Job inserted |
| `PrintCompleted` | Agent reported success |
| `PrintFailed` | Agent reported failure or timeout |
| `NotificationRequested` | Optional notify queued |
| `DoubleCaptureDetected` | Second provider capture on an order |

Handlers must be idempotent. `KitchenTasksCreated` and `PrintRequested` **notify only** — they do not insert tasks or jobs.

Do not emit `DeviceHeartbeatReceived` through the outbox.

## 10. What is not an aggregate

- Websocket sessions
- Frontend cart localStorage
- Provider SDK objects
- Prisma client
- Feature-flag strings in the UI
- Checkout / finalization application services

These are infrastructure or application concerns.
