# ADR 0015: Device HMAC with encrypted signing key

Status: Accepted  
Date: 2026-08-30  
Supersedes: raw `Authorization: Device id:secret`; also supersedes storing the HMAC key as `credential_hash` / Argon2

## Context

Request HMAC requires the server to recompute `HMAC-SHA256(deviceSigningKey, canonical)`. A one-way password hash (`credential_hash`) cannot be used as that key. Sending the key on every request is also rejected.

## Decision

V1 stores the HMAC **signing key encrypted at rest**:

- Pairing (TLS, single-use code, 10 minute TTL) generates a random key, sends it to the device **once**, encrypts it with a platform KEK, persists `credential_key_ciphertext` + `credential_key_version` (+ `credential_key_id` on rotate).
- Each request: `canonical = ts + method + path + bodyHash`; `signature = HMAC-SHA256(deviceSigningKey, canonical)`.
- Server unwraps the ciphertext, verifies with timing-safe compare, never logs plaintext.
- Rotation overwrites ciphertext (old key invalid). Revoke sets `REVOKED`. Replay window + timestamp skew apply.

Staff passwords remain Argon2 on `users.password_hash`. That algorithm is **not** used for device HMAC keys.

QR prints remain a **signed** payload (`locationId`, `kid`, signature), exchanged for a short-lived location capability. `orderAccessToken` is per order.
