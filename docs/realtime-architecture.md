# Realtime Architecture

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [ADR 0009](./adr/0009-websockets-for-realtime.md)

## 1. Role of realtime

WebSockets push **hints** that something changed. PostgreSQL remains the durable record.

If a message is dropped, a client must still become correct by refetching. If the API process restarts, clients reconnect and refetch. No business invariant lives only in a socket payload.

## 2. Transport

- Fastify + `@fastify/websocket` (or equivalent) on the same API origin.
- One connection per device/app.
- Auth on upgrade: **staff cookie** (Origin allowlist) or a **short-lived device WebSocket ticket** issued over HMAC HTTP (`POST /devices/me/ws-ticket`). Device HMAC signatures must **not** appear in the WS query string. WS upgrade is GET with an empty body.
- Tenant and location bound from auth. Client cannot subscribe to another location's topic.

No Redis adapter in V1. One API instance is the assumption (see [deployment-architecture.md](./deployment-architecture.md)). When a second API instance is added, introduce a pub/sub (Redis) **behind** the same gateway interface — domain modules still only emit events.

## 3. Topics

| Topic | Who | Events |
|---|---|---|
| `location:{id}:kiosk:{deviceId}` | That kiosk | Payment/order updates for its open orders |
| `location:{id}:cashier` | Cashiers | New cash-pending, confirmed, exceptions |
| `location:{id}:kitchen` | KDS | Task created/updated |
| `location:{id}:kitchen:{stationId}` | Filtered KDS | Same, station-scoped |
| `location:{id}:token-display` | TVs | Ready / completed / cancelled tokens |
| `location:{id}:menu` | All ordering devices | Availability, sold-out, publish |
| `location:{id}:admin` | Managers | Optional ops alerts |

Do not put PII on token-display topics.

## 4. Message shape

```text
{
  eventId,
  type,
  occurredAt,
  locationId,
  organizationId,
  payload,
  snapshotHint: { entity, id, version }
}
```

Clients treat `eventId` as de-dupe. After apply, if `version` gap detected, refetch entity.

## 5. Reconnect / recovery

1. On close/error: exponential backoff (1s, 2s, 5s, 10s, max 30s) + jitter.
2. On open: re-auth, resubscribe.
3. Mandatory snapshot:
   - Kiosk: open order + payment status
   - Kitchen: all non-terminal tasks for assigned stations
   - Token display: today's READY and recent COMPLETED
   - Cashier: unpaid cash queue + recent confirmed
   - Menu: `menu.version` / ETag; refetch if stale
4. Optional `Last-Event-Id` is **not** required in V1 if snapshots are cheap. Add later if payloads grow.

Heartbeat: server ping every 20s; device `last_seen_at` updated on ping or HTTP.

## 6. Fanout path

```text
DB commit (outbox_events)
  → dispatcher
  → RealtimeGateway.publish(topic, message)
  → sockets
```

If publish fails, drop (log). Clients recover via snapshot. Do not block the outbox on slow TVs; isolate gateway errors.

Alternatively, dispatcher marks outbox processed after **handlers that must be durable** (none of the WS sends). Realtime is a handler that swallows errors.

The outbox **row** must not itself insert kitchen tasks. The kitchen `OrderConfirmed` **handler** calls `KitchenProvisioningService` (see [ADR 0018](./adr/0018-kitchen-provisioning-downstream.md)). Kiosk/mobile sockets for a customer order require the `orderAccessToken` (or staff cookie / device WS ticket for cashier/KDS/TV).

### V1 realtime limitation (accepted)

The in-process hub lives in the **API** process. Worker provisioning may not immediately fan out through that hub. This is accepted because:

- kitchen/token state is durable in PostgreSQL
- KDS does an authoritative GET
- KDS polls/refetches
- reconnect resync exists

Do **not** add Kafka, Redis, or NATS in V1. Do **not** move kitchen task creation back into `PaymentFinalizationService` merely to get a realtime push.

## 7. What realtime must not do

- Confirm payments
- Be the only copy of a kitchen task
- Accept a client-sent "broadcast to location" without a domain command
- Cross tenant topics

## 8. Voice announcement

Token display speaks locally only when **server** `voiceAnnouncementEnabled` AND the local operator toggle are both true. The token-display GET exposes that single safe flag — not the full location settings object. Hydrate/reconnect must not re-announce already-seen READY tokens.

## 9. Scale later

| Trigger | Change |
|---|---|
| Second API replica | Redis pub/sub between gateways |
| Huge TV fanout | Separate read replica + snapshot cache |
| Kafka desire | Still only replace outbox transport, not WS |

SSE is an acceptable alternative for token-display and menu; WebSockets cover kitchen two-way (acks). Pick **WebSockets for all** in V1 to keep one path.
