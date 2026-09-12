/**
 * Best-effort abuse protection for a single API process.
 * Restart clears counters. Multi-instance production should replace this
 * with a PostgreSQL (or later Redis) store behind the same RateLimitStore.
 * See security.md §9 and PHASE-1-REMEDIATION-REPORT.md.
 */
import { sha256Hex } from "../lib/crypto.js";
import type { Clock } from "../lib/clock.js";
import { Errors } from "../lib/errors.js";

export interface RateLimitPolicy {
  limit: number;
  windowMs: number;
}

export const DEFAULT_RATE_LIMITS = {
  loginAccount: { limit: 5, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  loginIp: { limit: 20, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  redeemIp: { limit: 10, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  redeemCode: { limit: 8, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  pairUser: { limit: 30, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  catalogSessionIp: { limit: 20, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  catalogSessionQr: { limit: 10, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  orderIp: { limit: 40, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  orderLocation: { limit: 120, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  paymentIp: { limit: 40, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  paymentLocation: { limit: 120, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  webhookIp: { limit: 200, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  cashConfirmUser: { limit: 30, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  cashConfirmLocation: { limit: 60, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  kitchenMutateUser: { limit: 60, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  kitchenMutateLocation: { limit: 180, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  deviceWsTicketIp: { limit: 60, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
  deviceWsTicketDevice: { limit: 30, windowMs: 15 * 60 * 1000 } satisfies RateLimitPolicy,
};

export type RateLimitLimits = typeof DEFAULT_RATE_LIMITS;

export interface RateLimitKey {
  key: string;
  policy: RateLimitPolicy;
}

type Entry = { count: number; windowStart: number };

export class MemoryRateLimiter {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly clock: Clock,
    readonly limits: RateLimitLimits = DEFAULT_RATE_LIMITS,
  ) {}

  assertAllowed(keys: RateLimitKey[]): void {
    this.cleanup();
    const now = this.now();
    for (const { key, policy } of keys) {
      const entry = this.window(key, policy, now);
      if (entry.count >= policy.limit) {
        const retryAfterSeconds = Math.max(1, Math.ceil((entry.windowStart + policy.windowMs - now) / 1000));
        throw Errors.rateLimit(retryAfterSeconds);
      }
    }
  }

  hit(keys: RateLimitKey[]): void {
    const now = this.now();
    for (const { key, policy } of keys) {
      const entry = this.window(key, policy, now);
      entry.count += 1;
    }
  }

  reset(keys: string[]): void {
    for (const key of keys) {
      this.entries.delete(key);
    }
  }

  cleanup(maxAgeMs = 30 * 60 * 1000): number {
    const now = this.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (now - entry.windowStart >= maxAgeMs) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }

  private now(): number {
    return this.clock.now().getTime();
  }

  private window(key: string, policy: RateLimitPolicy, now: number): Entry {
    const existing = this.entries.get(key);
    if (!existing || now - existing.windowStart >= policy.windowMs) {
      const fresh = { count: 0, windowStart: now };
      this.entries.set(key, fresh);
      return fresh;
    }
    return existing;
  }
}

/** Hashed identifier. Never pass passwords or pairing-code plaintext. */
export function hashedRatePart(...parts: string[]): string {
  return sha256Hex(parts.join("|").toLowerCase()).slice(0, 16);
}

export function clientIp(request: { ip?: string }): string {
  return request.ip || "unknown";
}

export function loginRateKeys(
  limiter: MemoryRateLimiter,
  ip: string,
  organizationSlug: string,
  email: string,
): { keys: RateLimitKey[]; resetKeys: string[] } {
  const account = `login:acct:${hashedRatePart(ip, organizationSlug, email)}`;
  const ipKey = `login:ip:${hashedRatePart(ip)}`;
  return {
    keys: [
      { key: account, policy: limiter.limits.loginAccount },
      { key: ipKey, policy: limiter.limits.loginIp },
    ],
    resetKeys: [account, ipKey],
  };
}

export function redeemRateKeys(
  limiter: MemoryRateLimiter,
  ip: string,
  pairingCodeHash: string,
): { keys: RateLimitKey[]; resetKeys: string[] } {
  const ipKey = `redeem:ip:${hashedRatePart(ip)}`;
  const codeKey = `redeem:code:${hashedRatePart(pairingCodeHash)}`;
  return {
    keys: [
      { key: ipKey, policy: limiter.limits.redeemIp },
      { key: codeKey, policy: limiter.limits.redeemCode },
    ],
    resetKeys: [ipKey, codeKey],
  };
}

export function pairRateKeys(limiter: MemoryRateLimiter, organizationId: string, userId: string): RateLimitKey[] {
  return [{ key: `pair:user:${hashedRatePart(organizationId, userId)}`, policy: limiter.limits.pairUser }];
}

/** Hashes locationId+kid only. Never pass QR signature or plaintext token. */
export function catalogSessionRateKeys(
  limiter: MemoryRateLimiter,
  ip: string,
  locationId: string,
  kid: string,
): RateLimitKey[] {
  return [
    { key: `catalog:ip:${hashedRatePart(ip)}`, policy: limiter.limits.catalogSessionIp },
    { key: `catalog:qr:${hashedRatePart(locationId, kid)}`, policy: limiter.limits.catalogSessionQr },
  ];
}
