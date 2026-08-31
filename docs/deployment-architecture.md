# Deployment Architecture

Status: Phase 0 design — **remediated 2026-08-30**

## 1. Recommendation (V1)

**Single VM or single Docker Compose stack + managed PostgreSQL.**

```text
[ browsers / tablets ]
        |
     HTTPS
        |
 [ Caddy or Nginx ]
        |
 [ api : Fastify ]
        |
 [ PostgreSQL ]
```

Frontends are static assets (Vite build) served by the same proxy or object storage.

No Kubernetes. No Kafka. No service mesh.

## 2. Docker Compose (local + first production)

Services:

| Service | Role |
|---|---|
| `api` | Modular monolith |
| `worker` | Same image: outbox claim (`SKIP LOCKED`) + **required** `PaymentReconciliationWorker` |
| `postgres` | 16 |
| `caddy` / `nginx` | TLS, static apps, `/api` proxy, `/ws` upgrade |
| optional `mailhog` | Dev only |

Outbox and reconciliation may run in-process or as `node dist/worker.js` from the **same image**. Multiple workers are safe because of `FOR UPDATE SKIP LOCKED` and `claim_until`. Still not a microservice.

Printer agents run **on restaurant LAN**, not in Compose.

## 3. Environments

| Name | Purpose |
|---|---|
| `local` | Compose, mock pay, mock print |
| `staging` | One tenant, test provider keys |
| `production` | Real tenants |

Promote images, not "click deploy from laptop".

## 4. Data

- Daily managed backups of Postgres (provider snapshots + WAL if available).
- Migrations via Prisma migrate in release pipeline, never click-ops.
- Do not expose Postgres to the internet.

## 5. Scaling path

| Symptom | Next step |
|---|---|
| API CPU | Bigger VM |
| Two replicas needed | Sticky sessions or Redis for WS; still one DB |
| Read-heavy reports | Read replica later |
| Multi-region India+Gulf | New problem; not V1 |

## 6. Health

`GET /health/live` — process up  
`GET /health/ready` — Postgres ping, outbox lag optional

Do not make ready fail because a printer in Madhapur is offline.

## 7. Observability (deploy view)

- Structured JSON logs to stdout
- `requestId` and `correlationId` generated at proxy/API and copied onto order, payment, outbox, print jobs
- Future: Prometheus `/metrics` when we need dashboards
- Uptime check on `/health/ready`

Important metrics (export when instrumentation lands):

- orders per minute
- payment success %
- payment create/confirm latency
- failed payments
- webhook failures / invalid signatures
- print failures
- kitchen prep time (confirm → ready)
- order completion time (confirm → completed)

## 8. Secrets

Compose `.env` locally (gitignored). Production: host env or a simple secret manager. Rotate provider webhook secrets without a rebuild if possible.

## 9. Restaurant network

Tablets need outbound HTTPS to the API. LAN printers need the agent. Token TVs are just browsers.

If the shop has no public IP, that is fine — all connections are outbound or browser-originated.

## 10. Retention (M15)

Not V1 work. When needed: time-partition `orders`, `audit_logs`, `outbox_events`; archive processed outbox. Do not shard by location in V1.
