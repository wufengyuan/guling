// Local accounts (REQ-TEN-003, spec 002 AC5). SSO providers implement the same interface in step 4.1.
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
  recordFailure(tenantId: string, memberId: string, failedLogins: number, lockedUntil: Date | null): Promise<void>;
  recordSuccess(tenantId: string, memberId: string): Promise<void>;
}

export type AuthResult = { ok: true; tenantId: string; memberId: string } | { ok: false; reason: 'invalid-credentials' };

export interface IdentityProvider {
  authenticate(tenantCode: string, login: string, password: string): Promise<AuthResult>;
}

export const MAX_FAILED_LOGINS = 5;
export const LOCK_MINUTES = 15;

export class LocalIdentityProvider implements IdentityProvider {
  private readonly store: LoginStore;
  private readonly clock: Clock;

  constructor(store: LoginStore, clock: Clock = systemClock) {
    this.store = store;
    this.clock = clock;
  }

  async authenticate(tenantCode: string, login: string, password: string): Promise<AuthResult> {
    const fail: AuthResult = { ok: false, reason: 'invalid-credentials' };
    const record = await this.store.lookup(tenantCode, login);
    // Same work and the same answer whether or not the account exists (no enumeration by timing or message).
    const matches = await verifyPassword(password, record?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (record === undefined || record.passwordHash === null || record.status !== 'active') return fail;
    const now = this.clock.now();
    if (record.lockedUntil !== null && record.lockedUntil > now) return fail;
    if (!matches) {
      const failed = record.failedLogins + 1;
      const lock = failed >= MAX_FAILED_LOGINS ? new Date(now.getTime() + LOCK_MINUTES * 60_000) : null;
      await this.store.recordFailure(record.tenantId, record.memberId, lock ? 0 : failed, lock);
      return fail;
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
    this.buckets.set(key, b);
    if (this.buckets.size > 100_000) this.buckets.clear(); // bound memory under abuse
    return allowed;
  }
}
