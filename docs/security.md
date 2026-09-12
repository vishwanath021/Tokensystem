# Security

Status: Phase 0 design — **remediated 2026-08-30**  
Related: [ADR 0015](./adr/0015-device-and-qr-auth.md), [ADR 0016](./adr/0016-staff-login-org-slug.md), [multi-tenancy.md](./multi-tenancy.md)

## 1. Principles

- Least privilege per actor.
- Tenant context from credentials, not request bodies.
- Kiosk ordering is public **to that device**, not to the internet without a bound location.
- Administrative operations always require staff auth + permission + `canAccessLocation`.
- Payment truth is signed provider data for a **specific provider account**.
- Secrets never reach logs, print payloads, or frontend bundles.
- Shared kiosks must not expose the previous customer’s order.

## 2. Staff authentication (H11)

**V1 login (the only model):**

```text
organizationSlug + email + password
```

Users may share an email across organizations. The server **resolves organization by slug first**, then loads `users` where `(organization_id, email)`.

| Concern | Rule |
|---|---|
| Session | HTTP-only cookie (preferred) or JWT. Claims include `userId`, `organizationId`, `roleAssignments` (scope type + scope id). **Not** a client-writable `locationId`. |
| Active location | Server sets after `canAccessLocation`. Switching is a server call that re-issues the session. |
| Tenant switching | Not a “swap org on the same session.” Sign out and sign into another slug. |
| Forgot password | Form requires `organizationSlug + email`. Reset tokens are org-scoped. |
| Platform admin | Separate login (`platform` realm), break-glass into a tenant with audit. Not the restaurant OWNER role. |
| Password | Argon2id. Reset via email for staff only. |

## 3. Location authorization (H13)

```text
canAccessLocation(userContext, location) → boolean

1. location.organization_id must equal user.organizationId (else false).
2. If any role has scope ORGANIZATION on that org → true (all locations in the org).
3. If any role has scope RESTAURANT and scope_id == location.restaurant_id → true.
4. If any role has scope LOCATION and scope_id == location.id → true.
5. Else false.
```

**No sibling brand access.** A Sri Sai Tiffins restaurant manager cannot access ABC Biryani Gachibowli.

Location is taken from the **device record**, the **staff active location** (already authorized), or the **resource** (order.location_id). Do not accept an arbitrary body `locationId` as authority.

Tests: org role, restaurant role on child only, location role exact, sibling restaurant denied, other org denied.

## 4. Device authentication (H6)

Do **not** send the signing key on each request. Do **not** store it as Argon2 / bcrypt / any one-way password hash. The server must **verify** HMAC, so it must possess (or unwrap) the same key the device uses.

**V1 design: encrypted signing key at rest** (the only V1 model).

**Pairing**

1. Manager (`device.pair`) creates a **single-use** pairing code, TTL 10 minutes. Expired or reused codes → 401.
2. Device redeems the code **once** over TLS.
3. Server generates a cryptographically random **device signing key** (e.g. 32 bytes).
4. Server sends `{ deviceId, deviceSigningKey }` to the device **once**. The device stores it in the most protected storage available (Android Keystore / equivalent). It is never sent again in plaintext.
5. Server encrypts the key with a platform encryption key from the secret manager (`DEVICE_CREDENTIAL_KEK`, versioned). Database stores ciphertext, **not** the plaintext key and **not** a password hash:

   - `credential_key_ciphertext`
   - `credential_key_version` (KEK version used)
   - `credential_key_id` (optional rotation id for this device key)

There is **no** `credential_hash` column. Argon2 is for staff passwords only.

**Request signing**

```text
canonical = timestamp + "\n" + method + "\n" + path + "\n" + bodyHash
signature = HMAC-SHA256(deviceSigningKey, canonical)
headers:
  X-Device-Id: <deviceId>
  X-Device-Ts: <unix seconds>
  X-Device-Sign: <hex or base64>
```

`bodyHash` = SHA-256 of the raw body (empty string if no body). Kitchen/device JSON mutations use the same `request.rawBody` as order/payment routes. A WebSocket upgrade is GET with an empty body.

Browser WebSockets cannot set HMAC headers. **Do not** put `x-device-id` / timestamp / signature in the WS query string. The device obtains a short-lived, hashed-at-rest, one-time ticket via `POST /devices/me/ws-ticket` using normal HMAC headers, then connects with only `ticket` + `locationId`. Ticket purpose (`KITCHEN_WS` vs `TOKEN_DISPLAY_WS`) and station/location are bound server-side. Staff cookie WS remains Origin-checked.

**Verification:** load device → reject if `REVOKED` → decrypt `credential_key_ciphertext` with KEK `credential_key_version` → recompute HMAC → **timing-safe** compare. Plaintext key lives only in memory for that verify; **never log it**. Never log WS ticket plaintext.

| Rule | Value |
|---|---|
| Clock skew | Reject if `|now - ts| > 60s` |
| Replay | Persist `(deviceId, ts, bodyHash)` briefly (e.g. 2 minutes); reject reused ts+hash |
| Rotation | Manager issues a new signing key (new ciphertext + `credential_key_id`). Device must re-pair or receive the new key over an authenticated rotate endpoint. **Previous key immediately invalid** (old ciphertext overwritten). In-flight requests signed with the old key fail after rotation. |
| KEK rotation | Re-encrypt ciphertext under a new `credential_key_version` without changing the HMAC key the device holds. |
| Revoke | `devices.status = REVOKED` → 401. Ciphertext may be wiped. |
| Types | Kiosk cannot call cashier/admin routes; token-display cannot place orders |

Kiosk WebView: treat XSS as device compromise. Do not serve admin origin on the kiosk origin.

## 5. Customer mobile QR and order access (H5, H6)

**Location QR**

Printed QR is a **signed capability**, not a slug alone. Conceptual payload:

```text
{
  locationId,          // or location slug resolved server-side
  organizationId,      // optional denormalized, still verified
  kid,                 // which QR signing key
  issuedAt, expiresAt, // optional on the print
  signature            // over the canonical payload using the key identified by kid
}
```

The app sends this payload to `POST /ordering-sessions`. The server loads the key for `kid`, verifies the signature, checks expiry and that the location is active. A QR that is only `locationSlug + kid` **without a signature is invalid**.

Keys: per-organization QR signing keys (or rotatable platform keys). Multiple `kid`s during rotation.

Response: **short-lived location capability** (e.g. 15–60 minutes) allowing browse + `placeOrder` for **that location only**. The laminated sticker can stay; the exchanged session expires.

**Order access token**

Issued at `placeOrder`. Opaque, hashed at rest, bound to one order, TTL (default 4 hours). Authorizes: read that order, poll that payment, WS for that order, see token.

Does **not** authorize other order UUIDs, admin, refunds, or location lists.

**Removed:** `GET /devices/me/latest-order`.

Next customer on the same kiosk does not inherit the previous `orderAccessToken` (it lives only in the previous tab/sessionStorage).

Cashier search is a separate privileged workflow.

## 6. Authorization (RBAC)

V1: **system roles** with a static permission map in code (M11). Tables for custom roles can wait.

| Role | Typical permissions |
|---|---|
| OWNER | All org scopes |
| MANAGER | Menu, availability, devices, reports, cancel/refund at authorized locations |
| CASHIER | Cash confirm, search orders, reprint, mark collected |
| KITCHEN | Task transitions |
| VIEWER | Reports read |

Sensitive: `payment.cash_confirm`, `order.cancel`, `order.refund`, `order.manual_override`, `menu.price.write`, `menu.availability.write`, `settings.write`, `device.pair`, `print.reprint`.

Kiosk device grant: draft, place, pay/poll **via orderAccessToken**. No refund, no price edit.

## 7. Webhooks

- URL uses `provider_accounts.public_id`.
- Signature with **that** account’s secret (`secret_ref`).
- Then `payment.organization_id == account.organization_id`.
- Invalid → 4xx. Timing-safe compare. Raw body isolated from JSON parser.

## 8. Secret management

| Secret | Where |
|---|---|
| DATABASE_URL | Env / vault |
| Session key | Env |
| Device hashing pepper | Env |
| Provider webhook/API secrets | Vault via `secret_ref` — never in `location_settings` JSON |
| QR signing keys | Vault, keyed by `organization_id` + `kid` |

Frontend may contain only public checkout **credential refs**, never webhook secrets.

## 9. Rate limiting

Staff login (IP + slug + email), device pair, place order (device + location), public QR exchange (IP), webhooks (high ceiling, monitored).

## 10. Secure logging

Allow: `requestId`, `correlationId`, `organizationId`, `locationId`, `deviceId`, `orderId`, `paymentId`, `userId`, `providerAccountId`.

Deny: passwords, **device signing keys** (plaintext or decrypted), `orderAccessToken` plaintext, Authorization / HMAC headers, raw webhooks, card data. Never log `credential_key_ciphertext` decryption output.

## 11. API security

TLS, CORS allowlists, helmet, pagination, 404 on cross-tenant and unauthorized location ids.

## 12. Audit

Required in the **same transaction** as the action (M7):

- price / availability changes
- **cash confirm** and **PAYMENT_FINALIZED**
- **UNEXPIRE_ON_CAPTURE** / **UNCANCEL_ON_CAPTURE**
- refund, cancel, reprint, manual override
- capability / provider account / config changes
- device pair / revoke / rotate
- role changes
- `DOUBLE_CAPTURE_DETECTED`

## 13. Kiosk vs admin

Separate apps and origins. API enforces: a stolen kiosk HMAC cannot refund or edit GST.

## 14. Threat notes

| Threat | Mitigation |
|---|---|
| Stolen tablet | Revoke + rotate signing key; HMAC replay window |
| Shared tablet peek | No latest-order; orderAccessToken in session only |
| Replay placeOrder | `idempotency_keys` |
| Fake payment success | Ignore client; verify webhook + finalize |
| Webhook spoof / wrong org | Account secret + org match |
| Sibling restaurant | `canAccessLocation` |
| Staff email in two orgs | Login requires slug |
