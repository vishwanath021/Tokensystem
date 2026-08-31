# ADR 0016: Staff login is organizationSlug + email + password

Status: Accepted  
Date: 2026-08-30

## Context

Users are unique on `(organization_id, email)`. Email-only login is ambiguous.

## Decision

V1 login requires `organizationSlug + email + password`. Forgot-password is org-scoped. Sessions do not switch organizations. Platform admin is a separate realm.
