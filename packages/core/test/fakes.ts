// In-memory implementations of core storage ports for unit tests.
import { createHmac } from 'node:crypto';
import type { CredentialContext, CredentialStore, LoginRecord, LoginStore, WebSessionRecord, WebSessionStore } from '../src/index.ts';

export class MemoryCredentialStore implements CredentialStore {
  rows = new Map<string, CredentialContext & { revoked: boolean; expiresAt?: Date }>();
  failNext = false;
  async insert(hash: string, ctx: CredentialContext, expiresAt?: Date) {
    this.rows.set(hash, { ...ctx, revoked: false, ...(expiresAt === undefined ? {} : { expiresAt }) });
  }
  async lookup(hash: string) {
    if (this.failNext) throw new Error('db down');
    const r = this.rows.get(hash);
    if (r === undefined || r.revoked) return undefined;
    const { revoked: _r, expiresAt: _e, ...ctx } = r;
    return ctx;
  }
  async revoke(_t: string, hash: string) {
    const r = this.rows.get(hash);
    if (r) r.revoked = true;
  }
  /** Like PgCredentialStore: the session's own credentials and its executors' (spec 024 AC4 cascade). */
  async revokeSession(_t: string, sessionId: string) {
    for (const r of this.rows.values()) if (r.sessionId === sessionId || r.parentSessionId === sessionId) r.revoked = true;
  }
  async revokeAllForMember(_t: string, memberId: string) {
    for (const r of this.rows.values()) if (r.memberId === memberId) r.revoked = true;
  }
  async revokeForMemberSpace(_t: string, memberId: string, spaceId: string) {
    const out = new Set<string>();
    for (const r of this.rows.values()) {
      if (r.memberId === memberId && r.spaceId === spaceId && !r.revoked) {
        r.revoked = true;
        out.add(r.parentSessionId ?? r.sessionId);
      }
    }
    return [...out];
  }
}

export class MemoryWebSessionStore implements WebSessionStore {
  rows = new Map<string, WebSessionRecord & { revoked: boolean }>();
  failLookup = false;
  async insert(hash: string, tenantId: string, memberId: string, expiresAt: Date) {
    this.rows.set(hash, { tenantId, memberId, currentSpaceId: null, lastSeenAt: new Date(expiresAt.getTime() - 12 * 3600_000), expiresAt, revoked: false });
  }
  async lookup(hash: string) {
    if (this.failLookup) throw new Error('db down');
    const r = this.rows.get(hash);
    return r && !r.revoked ? r : undefined;
  }
  async touch(_t: string, hash: string, at: Date) {
    const r = this.rows.get(hash);
    if (r) r.lastSeenAt = at;
  }
  async setSpace(_t: string, hash: string, spaceId: string) {
    const r = this.rows.get(hash);
    if (r) r.currentSpaceId = spaceId;
  }
  async revoke(_t: string, hash: string) {
    const r = this.rows.get(hash);
    if (r) r.revoked = true;
  }
  async revokeAllForMember(_t: string, memberId: string) {
    for (const r of this.rows.values()) if (r.memberId === memberId) r.revoked = true;
  }
}

export class MemoryLoginStore implements LoginStore {
  records = new Map<string, LoginRecord>();
  lookups = 0;
  async lookup(code: string, login: string) {
    this.lookups++;
    return this.records.get(`${code}/${login}`);
  }
  now: () => Date = () => new Date();
  misses = 0;
  async recordFailure(_t: string, memberId: string, max: number, lockMinutes: number) {
    for (const r of this.records.values()) {
      if (r.memberId !== memberId) continue;
      const failed = r.failedLogins + 1;
      if (failed >= max) Object.assign(r, { failedLogins: 0, lockedUntil: new Date(this.now().getTime() + lockMinutes * 60_000) });
      else r.failedLogins = failed;
    }
  }
  async recordMiss() {
    this.misses++;
  }
  async recordSuccess(_t: string, memberId: string) {
    for (const r of this.records.values()) if (r.memberId === memberId) Object.assign(r, { failedLogins: 0, lockedUntil: null });
  }
  failRehash = false;
  /** Runs between the login's lookup and the rehash write (a concurrent password change in a test). */
  beforeRehash: (() => void) | undefined;
  async updatePasswordHash(_t: string, memberId: string, oldHash: string, newHash: string) {
    if (this.failRehash) throw new Error('db down');
    this.beforeRehash?.();
    let written = false;
    for (const r of this.records.values()) {
      if (r.memberId === memberId && r.passwordHash === oldHash) {
        r.passwordHash = newHash;
        written = true;
      }
    }
    return written;
  }
}

export const fixedClock = (iso: string) => {
  let t = new Date(iso).getTime();
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
};

/** A synthetic tenant HMAC (spec 021 T024 / review M1): HMAC-SHA256 under a per-tenant test key, version 1. */
export const fakeTenantHmac = {
  hmac: async (tenantId: string, data: Uint8Array) => ({ mac: createHmac('sha256', `test-key:${tenantId}`).update(data).digest(), kekVersion: 1 }),
};
