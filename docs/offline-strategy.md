# Offline Strategy

Status: Phase 0 design

Indian restaurants often have flaky Wi-Fi. Design for **degraded online**, not a full offline POS, in V1.

## 1. What V1 will do

| Capability | Offline behavior |
|---|---|
| Menu browse | Cache last published menu + images on the device |
| Availability | Stale until reconnect; on reconnect refetch + subscribe |
| Place order | Queue **one** retry of a failed HTTP place if no response; never retry after an unknown success without idempotency key |
| UPI | May show QR only if payment session already created online. Never show success from local guess. |
| Cash place | If API unreachable, do **not** invent an order number. Show "network down, use counter". Optional later: local cash queue. |
| Kitchen | If socket dies, keep last snapshot on screen, mark "reconnecting", refetch on resume. Do not cook from a second local DB as truth. |
| Token display | Same as kitchen |
| Printing | Agent prints from already-queued jobs; if API down, finish claimed jobs only |

## 2. Menu and image cache

- On kiosk boot / interval: `GET /menu` with `ETag` / `version`.
- Persist in IndexedDB (or Android WebView analog).
- Images: Cache-Control + service worker or explicit blob cache. Prefer CDN URLs.
- Sold-out updates arrive via websocket when online; if offline, customer may attempt an item that just sold out → server rejects on place. That is acceptable.

Do not build a custom image CDN in Phase 1.

## 3. Reconnection

See [realtime-architecture.md](./realtime-architecture.md). HTTP clients treat 5xx/network as retryable with backoff. 4xx domain errors are not retried.

## 4. Order retry

Every `placeOrder` carries a client-generated **Idempotency-Key** persisted on the device **before** the request.

```text
if timeout:
  retry SAME key
  server returns original order if first attempt committed
if device dies before storing key:
  user may double-submit → two drafts possible
  mitigate: write key to disk first
```

Never generate a new key for a retry of the same cart intent.

## 5. UPI and honesty

Forbidden UI states while offline or unverified:

- "Paid"
- "Payment successful"
- Green check that implies capture
- Token number invented locally

Allowed:

- "Waiting for confirmation…"
- "Network issue. If you paid, do not pay again. Call the cashier."
- Poll `GET /payments/:id` when back online.

The provider app may show success while our backend has not. That is why copy must tell the customer not to pay twice.

## 6. Cash during outages (discussion, not V1 build)

Possible later design:

- Cashier app records a **local** ticket with a temporary id.
- On reconnect, upload with idempotency keys.
- Token allocation **must** happen server-side; local tokens will collide.

Because token clocks cannot be split across offline devices without a reserved range protocol (easy to get wrong at 50-customer rush), **V1 does not allow offline token issue**.

Practical V1 fallback: keep a paper token pad for total outages. TokenSystem is not the generator during a blackout. This is an operational procedure, not software.

## 7. What we will not overbuild now

- CRDTs for carts
- Peer-to-peer tablet consensus
- Local PostgreSQL on each tablet
- Offline UPI capture
- Multi-day queued order sync

## 8. Assumptions

- A location has *some* connectivity most of the service period.
- Minutes-long blips are common; hours-long outages fall back to paper/cash drawer.
- The API and Postgres are hosted with better uptime than shop Wi-Fi; the weak link is last-mile.
