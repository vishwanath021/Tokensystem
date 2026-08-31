# PHASE 0.1 — Final validation

**Date:** 2026-08-30  
**Scope:** Documentation-only corrections after external review. No Phase 1.

Two ambiguities from the approved Phase 0 remediation are now specified in the **source** architecture documents.

---

## 1. Device HMAC storage design

**Chosen V1 model: encrypted signing key at rest.** Not a derivation scheme. Not Argon2.

At pairing (TLS, single-use code, 10-minute TTL):

1. Server generates a cryptographically random **device signing key**.
2. Sends `{ deviceId, deviceSigningKey }` to the device **once**.
3. Encrypts the key with a versioned platform KEK from the secret manager.
4. Persists `credential_key_ciphertext`, `credential_key_version`, `credential_key_id`.

Each request:

```text
canonical = timestamp + "\n" + method + "\n" + path + "\n" + bodyHash
signature = HMAC-SHA256(deviceSigningKey, canonical)
```

Headers: `X-Device-Id`, `X-Device-Ts`, `X-Device-Sign`. Clock skew 60s. Replay cache on `(deviceId, ts, bodyHash)`.

There is **no** `credential_hash` column. Argon2 remains only for `users.password_hash`.

**Authoritative:** [docs/security.md](./docs/security.md) §4, [docs/database-design.md](./docs/database-design.md) §4.7, [docs/adr/0015-device-and-qr-auth.md](./docs/adr/0015-device-and-qr-auth.md).

---

## 2. Why the backend can verify HMAC correctly

Verification needs the **same secret** the client used to sign. A one-way hash cannot produce that secret.

The server **unwraps** `credential_key_ciphertext` with KEK `credential_key_version`, computes HMAC, and compares with a **timing-safe** compare. The plaintext key exists only in memory for that request. It is never logged.

---

## 3. Key rotation / revocation

| Action | Behavior |
|---|---|
| Device key rotate | New random key; ciphertext overwritten; `credential_key_id` increments; old signatures fail immediately |
| KEK rotate | Re-encrypt ciphertext; `credential_key_version` changes; device still holds the same HMAC key |
| Revoke | `devices.status = REVOKED` → 401; ciphertext may be wiped |
| Re-pair | New pairing code; new signing key |

---

## 4. Database fields changed (devices)

| Removed | Added |
|---|---|
| `credential_hash` | `credential_key_ciphertext` |
| | `credential_key_version` |
| | `credential_key_id` |

---

## 5. PSP payment uniqueness

```text
UNIQUE (provider_account_id, provider_payment_id)
WHERE provider_payment_id IS NOT NULL
```

Not `(provider, provider_payment_id)`. Lookup is `(provider_account_id, provider_payment_id)`.

Refunds: `UNIQUE (provider_account_id, provider_refund_id) WHERE provider_refund_id IS NOT NULL`. Optional: `(provider_account_id, provider_order_id)`.

---

## 6. PSP webhook-event uniqueness

```text
UNIQUE (provider_account_id, provider_event_id)
```

Native provider event ids are stored as received. Dedup is still **per merchant account**. Not `(provider, provider_event_id)`.

---

## 7. Deterministic event ID formula

- Native stable event id → `eventId` = that id; uniqueness still `(provider_account_id, eventId)`.
- Else:

```text
sha256(provider | providerAccountId | providerPaymentId | status | amountPaise | eventType)
```

(`|` is the literal separator.) Status is included so PENDING and SUCCEEDED do not collapse.

---

## 8. Multi-provider-account collision tests

Added in [docs/testing-strategy.md](./docs/testing-strategy.md):

- Account A event `123` and account B event `123` → both accepted.
- Account A payment `pay_123` and account B payment `pay_123` → both persist; no unique violation.

HMAC tests added: valid, invalid, wrong key, rotated key, revoked, replay, expired timestamp.

---

## 9. Files changed

- `docs/security.md`
- `docs/database-design.md`
- `docs/payment-architecture.md`
- `docs/multi-tenancy.md`
- `docs/testing-strategy.md`
- `docs/domain-model.md`
- `docs/architecture.md` (device module wording)
- `docs/implementation-roadmap.md` (pairing/HMAC note)
- `docs/adr/0015-device-and-qr-auth.md`
- `docs/adr/0014-provider-accounts.md`
- `docs/adr/0005-payment-provider-port.md`
- `docs/adr/README.md`
- `PHASE-0-ARCHITECTURE-REVIEW.md` (critical uniques summary only)
- `PHASE-0.1-FINAL-VALIDATION.md` (this file)

QR clarification: printed QR is a **signed** payload (`locationId`, `kid`, signature), not slug+kid alone.

---

## 10. No application functionality

No `apps/`, no Prisma schema, no migrations, no SDKs, no UI. SQL/TypeScript in docs remain non-executable sketches.

Do not start Phase 1.

---

## Contradiction scan

Searched source architecture (`docs/**`) for leftover live design that conflicts with this correction.

| Term | Result |
|---|---|
| `credential_hash` | Only **negations** (“there is no `credential_hash`”) and ADR 0015 “supersedes … credential_hash”. No column spec. **Clean.** |
| `credential_key` | Live fields: `credential_key_ciphertext`, `credential_key_version`, `credential_key_id`. **Consistent.** |
| `deviceSecret` | **No remaining uses** in `docs/`. Signing key is `deviceSigningKey`. **Clean.** |
| `provider_event_id` unique | Live unique is `(provider_account_id, provider_event_id)`. Explicit “do not unique on `(provider, provider_event_id)` alone.” **Clean.** |
| `provider_payment_id` unique | Live unique is `(provider_account_id, provider_payment_id) WHERE NOT NULL`. Explicit “do not unique on `(provider, provider_payment_id)` alone.” **Clean.** |
| `NormalizedPaymentEvent.eventId` | Native id or sha256 including `providerAccountId`; inbox unique account-scoped. **Clean.** |

Historical files (`PHASE-0-SELF-REVIEW.md`, `PHASE-0-REMEDIATION-*.md`) still describe the **old** defects; they are not implementation sources.

HMAC canonical string, rotation, revocation, replay, and skew are specified in `docs/security.md` §4 and match the encrypted-key model.

PHASE 0.1 STATUS: READY FOR EXTERNAL REVIEW
