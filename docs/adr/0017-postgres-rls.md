# ADR 0017: PostgreSQL RLS at organization scope

Status: Accepted  
Date: 2026-08-30

## Context

“Cross-tenant leakage must be impossible” cannot rest on Prisma `WHERE` alone.

## Decision

Enable `FORCE ROW LEVEL SECURITY` on tenant-owned tables. Each transaction `SET LOCAL app.organization_id`. Application queries still filter explicitly. Location isolation stays in `canAccessLocation` (no location RLS in V1). Ship RLS in Phase 1 with the first tenant tables.
