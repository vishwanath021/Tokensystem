# Architecture Decision Records

Format: short, one decision per file. Status is `Accepted` for Phase 0 unless superseded later.

| ADR | Title |
|---|---|
| [0001](./0001-modular-monolith.md) | Modular monolith, not microservices |
| [0002](./0002-organization-restaurant-location.md) | Org → restaurant → location |
| [0003](./0003-prisma-postgresql.md) | PostgreSQL + Prisma |
| [0004](./0004-transactional-outbox.md) | Transactional outbox, no Kafka |
| [0005](./0005-payment-provider-port.md) | PaymentProvider port |
| [0006](./0006-money-as-integer-paise.md) | Money as integer paise |
| [0007](./0007-token-sequence-locking.md) | Token sequences with row locking |
| [0008](./0008-anonymous-ordering.md) | Anonymous ordering default |
| [0009](./0009-websockets-for-realtime.md) | WebSockets as hints, DB as truth |
| [0010](./0010-monorepo-layout.md) | Small monorepo, few packages |
| [0011](./0011-location-capabilities.md) | Location capabilities document |
| [0012](./0012-print-queue-decoupling.md) | Print queue decoupled from orders |
| [0013](./0013-checkout-finalization-orchestrator.md) | Checkout / finalize application services |
| [0014](./0014-provider-accounts.md) | Provider accounts and secret_ref |
| [0015](./0015-device-and-qr-auth.md) | Device HMAC with encrypted signing key |
| [0016](./0016-staff-login-org-slug.md) | Staff login with organization slug |
| [0017](./0017-postgres-rls.md) | Organization-level RLS |
