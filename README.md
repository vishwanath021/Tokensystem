# TokenSystem

Smart self-ordering, token, payment, and kitchen platform for Indian tiffin centers, quick-service restaurants, bakeries, tea shops, canteens, food courts, and takeaway restaurants.

This repository is in **Phase 0: architecture and design**. No application functionality has been implemented.

## Product in one sentence

A customer walks up to a low-cost Android tablet (or scans a QR on their phone), orders anonymously, pays by UPI or cash, receives a token, and waits until the kitchen and token display say the food is ready.

## What this is

A **platform**, not a single kiosk app:

| Capability | Purpose |
|---|---|
| Self-ordering | Kiosk + customer mobile QR |
| Menu management | Categories, variants, add-ons, schedules, sold-out |
| Ordering | Shared backend for all channels |
| Payments | Provider-independent UPI + cash |
| Tokens | Daily/location-resettable customer numbers |
| Cashier | Cash confirmation, exceptions, reprints |
| Kitchen display | Station routing, preparation states |
| Printing | Customer receipt + kitchen KOT, queued and retryable |
| Token display | TV/monitor ready-token board |
| Notifications | Optional SMS / WhatsApp / push |
| Owner reporting | Sales, items, payments, kitchen times |
| Device management | Tablets, TVs, printers, cashier terminals |

## What this is not (yet)

- Expensive self-service kiosk hardware
- A delivery marketplace
- A full hotel/restaurant ERP
- Microservices, Kafka, or Kubernetes

## Design principles

1. **Anonymous by default.** Order and token identify the transaction. Name, email, and mobile are optional.
2. **One backend, many channels.** Kiosk, mobile QR, and cashier share the same order, payment, token, and kitchen rules.
3. **Never trust the frontend for payment success.** Confirmation is server-side and idempotent.
4. **A paid customer must never lose their order.** Side effects (print, notify, realtime) are retryable, not transactional with payment.
5. **Cheap hardware, unreliable internet.** Design for ₹5,000–₹8,000 Android tablets and flaky networks.
6. **Simple now, evolvable later.** Modular monolith. Ports for payments, printing, and notifications.

## Current status

| Phase | Status |
|---|---|
| Phase 0 — Product architecture & technical foundation | **Remediated — see validation report** |
| Phase 1 — Foundation implementation | Not started |

**Stop here until architecture is approved.** Do not implement application functionality, UI, payment SDKs, or database migrations.

## Documentation

Start with the review, then the deep-dives:

| Document | Contents |
|---|---|
| [PHASE-0-ARCHITECTURE-REVIEW.md](./PHASE-0-ARCHITECTURE-REVIEW.md) | Executive review — **requires remediation** |
| [PHASE-0-SELF-REVIEW.md](./PHASE-0-SELF-REVIEW.md) | Historical independent review |
| [PHASE-0-REMEDIATION-REPORT.md](./PHASE-0-REMEDIATION-REPORT.md) | How C1–H13 were patched in source docs |
| [PHASE-0-REMEDIATION-VALIDATION.md](./PHASE-0-REMEDIATION-VALIDATION.md) | Second independent check |
| [PHASE-0.1-FINAL-VALIDATION.md](./PHASE-0.1-FINAL-VALIDATION.md) | HMAC key storage + account-scoped PSP ids |
| [docs/product-requirements.md](./docs/product-requirements.md) | Product scope, users, flows, constraints |
| [docs/architecture.md](./docs/architecture.md) | Modular monolith, modules, dependency rules |
| [docs/domain-model.md](./docs/domain-model.md) | Bounded contexts and aggregates |
| [docs/database-design.md](./docs/database-design.md) | PostgreSQL model, indexes, money, timezones |
| [docs/order-lifecycle.md](./docs/order-lifecycle.md) | Order state machine and side effects |
| [docs/payment-architecture.md](./docs/payment-architecture.md) | Providers, UPI, cash, webhooks, static QR |
| [docs/token-design.md](./docs/token-design.md) | Token allocation and concurrency |
| [docs/kitchen-architecture.md](./docs/kitchen-architecture.md) | KDS, stations, completion rules |
| [docs/printing-architecture.md](./docs/printing-architecture.md) | Print ports, queue, retry, reprint |
| [docs/realtime-architecture.md](./docs/realtime-architecture.md) | WebSockets, reconnect, durability |
| [docs/multi-tenancy.md](./docs/multi-tenancy.md) | Org → restaurant → location isolation |
| [docs/security.md](./docs/security.md) | AuthN/Z, devices, webhooks, secrets |
| [docs/offline-strategy.md](./docs/offline-strategy.md) | Cache, reconnect, what not to do offline |
| [docs/testing-strategy.md](./docs/testing-strategy.md) | Unit through E2E, critical scenarios |
| [docs/deployment-architecture.md](./docs/deployment-architecture.md) | Docker Compose, environments |
| [docs/implementation-roadmap.md](./docs/implementation-roadmap.md) | Phase 1+ sequence after approval |
| [docs/hardware-kiosk-investigation.md](./docs/hardware-kiosk-investigation.md) | What the repo says (and does not say) about kiosk hardware |
| [docs/adr/](./docs/adr/) | Architecture Decision Records |

## Intended stack (not installed)

| Layer | Choice |
|---|---|
| Monorepo | pnpm workspaces |
| API | Node.js, TypeScript, Fastify |
| Frontends | React, TypeScript, Vite |
| Database | PostgreSQL |
| ORM | Prisma |
| Validation | Zod |
| Realtime | WebSockets |
| Tests | Vitest + API integration + Playwright |
| Infra | Docker / Docker Compose |

## Intended monorepo (not created)

```text
apps/api              Fastify modular monolith
apps/kiosk            Tablet self-ordering
apps/admin            Owner / manager
apps/kitchen          Kitchen display
apps/cashier          Cashier / counter
apps/token-display    Customer token TV
packages/shared       Types, Zod contracts, constants
packages/ui           Shared presentational components (when needed)
docs/                 Architecture and ADRs
infra/                Docker Compose and deploy notes
```

See [ADR 0010](./docs/adr/0010-monorepo-layout.md) for why packages are not fragmented further.

## Target hardware

- Android tablets (₹5,000–₹8,000)
- Existing restaurant PCs
- Existing TVs / monitors
- Low-cost ESC/POS thermal printers
- Customer mobile phones

## Waiting for

Architecture approval to begin Phase 1. See [docs/implementation-roadmap.md](./docs/implementation-roadmap.md).
