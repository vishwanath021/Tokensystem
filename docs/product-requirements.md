# Product Requirements

Status: Phase 0 — approved for design, not for implementation  
Audience: founders, implementers, reviewers

## 1. Problem

Indian tiffin centers, QSR outlets, bakeries, tea/snack shops, canteens, and takeaway restaurants need a complete order loop:

browse → pay → token → kitchen → ready → collect

They cannot spend ₹60,000+ per kiosk. They already have cheap Android tablets, a TV, a thermal printer, and UPI. Customers should not create accounts. Lunch rush can put 20–50 people in line at once.

Existing POS tools are either too heavy, too cashier-centric, or do not treat token + kitchen + cheap-device self-order as one system.

## 2. Product statement

TokenSystem is a multi-tenant SaaS platform that lets a restaurant:

- take anonymous orders from kiosk, customer phone, and cashier
- collect UPI or cash
- issue a short customer token
- route work to kitchen stations
- print receipts and KOTs
- show ready tokens on a TV
- give the owner a truthful picture of sales and kitchen time

The kiosk is one channel. The product is the platform.

## 3. Primary users

| Actor | Needs a login? | Job |
|---|---|---|
| Customer (walk-in) | No | Order, pay, take token, wait, collect |
| Customer (phone QR) | No | Same as walk-in, on their phone |
| Cashier | Yes | Confirm cash, handle exceptions, reprint, override |
| Kitchen staff | Device auth, optional user | See tickets, accept, mark ready |
| Packer / counter | Device auth | See ready orders, mark collected |
| Manager | Yes | Menu, prices, availability, schedules, devices |
| Owner | Yes | Multi-location reporting, staff, billing (later) |
| Platform operator | Yes (internal) | Tenant onboarding, incidents |

Anonymous ordering is the default. Customer identity is optional and never required to complete a paid order.

## 4. Primary customer flow

1. Walk up to an Android tablet (or scan location QR).
2. Choose DINE IN or TAKEAWAY if the location enables both.
3. Browse the currently available menu.
4. Select items, variants, add-ons, quantities.
5. Review cart.
6. Place order.
7. Choose UPI or CASH (if enabled).
8. Complete payment.
9. Receive token.
10. Optionally print receipt.
11. Optionally send receipt/token to mobile (if phone provided).
12. Wait.
13. See and/or hear token when ready.
14. Collect food.

The customer is never asked for account, password, first name, last name, email, or mobile number as a condition of ordering.

## 5. High-volume constraints

A location may simultaneously run:

- multiple ordering tablets
- customer-phone QR ordering
- one or more cashiers
- kitchen displays
- kitchen printers
- token display TVs
- multiple kitchen stations

All channels share one backend and one location clock for tokens.

The system must not produce duplicate orders, payments, tokens, kitchen tickets, or prints because of concurrency, retries, or double taps.

## 6. In scope for the product (all phases)

- Multi-tenant SaaS: Organization → Restaurant → Location
- Location capabilities / feature configuration
- Menu: categories, items, variants, modifiers, tax, images, availability, schedules, location pricing
- Ordering channels: KIOSK, CUSTOMER_MOBILE, CASHIER (others later)
- Payments: UPI via provider port, cash via cashier confirmation
- Tokens: short numbers, reset policy, concurrency-safe
- Kitchen display and station routing
- Print queue: customer receipt + KOT
- Token display + optional voice
- Optional notifications
- Device inventory and heartbeat
- RBAC for staff
- Audit of sensitive actions
- Owner reporting
- Realtime updates over WebSockets, with DB as source of truth

## 7. Out of scope for MVP (Phase 1–2)

See also [implementation-roadmap.md](./implementation-roadmap.md).

- Delivery marketplaces and rider assignment
- Table-side waiter app and table management
- Third-party aggregator ingest (Swiggy/Zomato)
- Inventory / recipe costing
- Loyalty, wallets, gift cards
- Full offline paid UPI
- Automatic reconciliation of a restaurant's existing static PhonePe/GPay/Paytm QR to individual orders
- Multi-language UI (architecture must not block it)
- Kubernetes, Kafka, microservices
- Customer accounts

## 8. Channel rules

Ordering business rules live in the backend domain.

The kiosk, mobile web, and cashier UIs:

- may validate UX (empty cart, sold-out display)
- must not decide price, tax, token, payment success, or kitchen routing
- must send intent ("place this cart", "confirm this cash") and accept server state

Future channels (TABLE_QR, WAITER, API, DELIVERY, THIRD_PARTY) must reuse the same order/payment/token/kitchen services.

## 9. Payment rules (product)

- UPI is automatic via a payment provider. Frontend "success" is not confirmation.
- Cash is confirmed by a cashier. Unpaid cash orders do not enter the kitchen queue.
- A paid order must always be recoverable if the customer closes the screen.
- Duplicate provider webhooks must not duplicate money-side or kitchen-side effects.
- Refunds and cancellations are first-class, audited actions.

## 10. Kitchen rules (product)

One customer order has one token.

Items may route to several stations (IDLI, DOSA, FRY, BEVERAGE, PACKING). The customer still has one order.

The order becomes READY only when all required station work is ready (see [kitchen-architecture.md](./kitchen-architecture.md)).

## 11. Hardware assumptions

| Device | Role | Typical cost posture |
|---|---|---|
| Android tablet | Kiosk | ₹5,000–₹8,000 |
| Customer phone | Mobile ordering | Customer-owned |
| PC / browser | Admin, cashier, kitchen | Existing |
| TV / monitor | Token display | Existing |
| ESC/POS thermal printer | Receipt / KOT | Low-cost USB/Bluetooth/LAN |
| Optional speaker | Token announcement | Cheap USB/HDMI TV audio |

No dependency on purpose-built kiosk hardware.

## 12. Non-functional requirements

| Area | Requirement |
|---|---|
| Concurrency | Safe under 20–50 simultaneous customers plus kitchen/cashier traffic |
| Correctness | No duplicate order / payment / token / print from retries |
| Isolation | Cross-tenant reads/writes impossible even if the client sends another tenant's IDs |
| Latency | Interactive APIs typically < 300 ms p95 excluding payment-provider round trip |
| Availability | Modular monolith can restart; in-flight webhooks remain idempotent |
| Durability | PostgreSQL is the system of record; realtime is a projection |
| Cost | Runnable on a single VM + managed Postgres for early tenants |
| Operability | Structured logs with request, org, location, device, order, payment IDs |

## 13. Success for a first restaurant

A tiffin center can, on cheap hardware:

1. Publish breakfast/lunch/snack/dinner menus with schedules.
2. Take anonymous UPI and cash orders from a tablet.
3. Issue tokens that do not collide across tablets.
4. Show tickets on a kitchen screen (and optionally print KOT).
5. Show ready tokens on a TV.
6. Let the owner see today's sales without exporting a spreadsheet by hand.

## 14. Glossary

| Term | Meaning |
|---|---|
| Organization | Legal/billing tenant (e.g. ABC Foods Pvt Ltd) |
| Restaurant | Brand under an organization (e.g. Sri Sai Tiffins) |
| Location | Operating outlet (e.g. Madhapur). Most operational data lives here. |
| Channel | How the order was captured (KIOSK, CUSTOMER_MOBILE, CASHIER, …) |
| Token | Short customer-facing number. Not the database primary key. |
| Order number | Human-readable business reference (e.g. ORD-20260830-00152) |
| KOT | Kitchen order ticket (print) |
| KDS | Kitchen display system |
| Capability | Location-level on/off for a feature (cash, UPI, dine-in, …) |
| Port | Interface the domain depends on (payment, print, notify) |
| Adapter | Concrete implementation of a port |
