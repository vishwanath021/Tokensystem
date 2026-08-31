# ADR 0003: PostgreSQL and Prisma

Status: Accepted  
Date: 2026-08-30

## Context

We need strong constraints (unique tokens, unique provider payment ids), transactions, and a boring operational story. The preferred stack names Prisma unless there is a strong reason not to.

## Decision

Use PostgreSQL 16+ and Prisma. Use interactive transactions for confirmation. Use raw SQL only for sequence upserts and targeted races if the Prisma API is awkward.

## Consequences

- Schema lives in Prisma; migrations start in Phase 1, not Phase 0.
- Money uses `BigInt`.
- Tenant isolation is still our WHERE clauses, not Prisma's job alone.

## Alternatives rejected

- MongoDB: weak multi-row transactions and constraints for this domain.
- Drizzle: fine, but no strong reason to leave the default.
- TypeORM: heavier, weaker ecosystem fit with the rest of the stack.
