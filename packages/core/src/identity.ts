// Local accounts (REQ-TEN-003, spec 002 AC5). SSO goes through OidcLoginService (spec 016), not this interface.
import { DUMMY_PASSWORD_HASH, verifyPassword } from '@guling/crypto';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';

export interface LoginRecord {
  tenantId: string;
  memberId: string;
  passwordHash: string | null;
  status: string;
  lockedUntil: Date | null;
  failedLogins: number;
}

/** Storage port; lookup runs without tenant context (security definer function). */
export interface LoginStore {
  lookup(tenantCode: string, login: string): Promise<LoginRecord | undefined>;
  /**
   * Atomically counts one failure and locks the account when the count reaches `maxFailures`
   * (a single statement: concurrent guesses cannot overwrite each other's count).
   */
  recordFailure(tenantId: string, memberId: string, maxFailures: number, lockMinutes: number): Promise<void>;
  recordSuccess(tenantId: string, memberId: string): Promise<void>;
  /** One database round trip without effect, so every failure path costs the same (no timing oracle). */
  recordMiss(): Promise<void>;
}

/**
 * Failures say why and, when the account exists, which member (spec 016 AC5: audit only; callers answer every
 * failure identically).
 */
export type AuthResult = { ok: true; tenantId: string; memberId: string } | { ok: false; reason: 'invalid-credentials' | 'locked'; memberId?: string } | { ok: false; reason: 'busy' };

export interface IdentityProvider {
  authenticate(tenantCode: string, login: string, password: string): Promise<AuthResult>;
}

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;

/** Bounded concurrency for expensive password checks (each scrypt uses ~32 MB). */
export const MAX_CONCURRENT_HASHES = 4;
export const MAX_QUEUED_HASHES = 64;

export class LocalIdentityProvider implements IdentityProvider {
  private readonly store: LoginStore;
  private readonly clock: Clock;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(store: LoginStore, clock: Clock = systemClock) {
    this.store = store;
    this.clock = clock;
  }

  private async withSlot<T>(fn: () => Promise<T>): Promise<T | 'busy'> {
    if (this.active >= MAX_CONCURRENT_HASHES) {
      if (this.waiting.length >= MAX_QUEUED_HASHES) return 'busy';
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  async authenticate(tenantCode: string, login: string, password: string): Promise<AuthResult> {
    const record = await this.store.lookup(tenantCode, login);
    // Same work and the same answer whether or not the account exists (no enumeration by timing or message).
    const matches = await this.withSlot(() => verifyPassword(password, record?.passwordHash ?? DUMMY_PASSWORD_HASH));
    if (matches === 'busy') return { ok: false, reason: 'busy' };
    const usable = record !== undefined && record.passwordHash !== null && record.status === 'active';
    const locked = record?.lockedUntil != null && record.lockedUntil > this.clock.now();
    if (!usable || locked) {
      await this.store.recordMiss();
      if (record === undefined) return { ok: false, reason: 'invalid-credentials' };
      return { ok: false, reason: usable && locked ? 'locked' : 'invalid-credentials', memberId: record.memberId };
    }
    if (!matches) {
      await this.store.recordFailure(record.tenantId, record.memberId, MAX_FAILED_LOGINS, LOCK_MINUTES);
      return { ok: false, reason: 'invalid-credentials', memberId: record.memberId };
    }
    await this.store.recordSuccess(record.tenantId, record.memberId);
    return { ok: true, tenantId: record.tenantId, memberId: record.memberId };
  }
}

/** Per-key token bucket (in memory; a Valkey-backed implementation can replace it). */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly clock: Clock;

  constructor(capacity = 10, refillPerSecond = 1 / 6, clock: Clock = systemClock) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.clock = clock;
  }

  take(key: string): boolean {
    const now = this.clock.now().getTime() / 1000;
    const b = this.buckets.get(key) ?? { tokens: this.capacity, at: now };
    b.tokens = Math.min(this.capacity, b.tokens + (now - b.at) * this.refillPerSecond);
    b.at = now;
    const allowed = b.tokens >= 1;
    if (allowed) b.tokens -= 1;
    // Re-insert so Map order is least-recently-used first; evict the oldest key, never everyone's buckets.
    this.buckets.delete(key);
    this.buckets.set(key, b);
    if (this.buckets.size > 100_000) this.buckets.delete(this.buckets.keys().next().value!);
    return allowed;
  }
}
