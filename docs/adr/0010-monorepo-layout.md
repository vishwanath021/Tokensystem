# ADR 0010: Small monorepo layout

Status: Accepted  
Date: 2026-08-30

## Context

A suggested tree had many packages (`domain`, `database`, `contracts`, `payments`, `printing`, …). Premature packages slow builds and invite circular imports.

## Decision

```text
apps/api
apps/kiosk
apps/admin
apps/kitchen
apps/cashier
apps/token-display
packages/shared     # types, Zod, constants
packages/ui         # only when two apps share real components
docs/
infra/
```

Payment, printing, notification, domain, and Prisma live **inside `apps/api`** (folders/modules) until a second runtime must import them.

Customer mobile reuses the kiosk app (responsive / channel shell), not a seventh app, until UX diverges.

## Consequences

- Fewer package.json files.
- `packages/shared` prevents type drift between API and UIs.
- Printer agent may appear later as `apps/printer-agent` without moving domain.

## Alternatives rejected

- One package per port on day one.
- Separate mobile repo.
- Polyrepo.
