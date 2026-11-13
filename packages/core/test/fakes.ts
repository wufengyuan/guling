// In-memory implementations of core storage ports for unit tests.
import type { CredentialContext, CredentialStore, LoginRecord, LoginStore, WebSessionRecord, WebSessionStore } from '../src/index.ts';

export class MemoryCredentialStore implements CredentialStore {
  rows = new Map<string, CredentialContext & { revoked: boolean }>();
  failNext = false;
  async insert(hash: string, ctx: CredentialContext) {
    this.rows.set(hash, { ...ctx, revoked: false });
  }
  async lookup(hash: string) {
    if (this.failNext) throw new Error('db down');
    const r = this.rows.get(hash);
    if (r === undefined || r.revoked) return undefined;
    const { revoked: _r, ...ctx } = r;
    return ctx;
  }
  async revoke(_t: string, hash: string) {
    const r = this.rows.get(hash);
    if (r) r.revoked = true;
  }
  async revokeSession(_t: string, sessionId: string) {
    for (const r of this.rows.values()) if (r.sessionId === sessionId) r.revoked = true;
  }
  async revokeAllForMember(_t: string, memberId: string) {
    for (const r of this.rows.values()) if (r.memberId === memberId) r.revoked = true;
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
  async recordFailure(_t: string, memberId: string, failed: number, lockedUntil: Date | null) {
    for (const r of this.records.values()) if (r.memberId === memberId) Object.assign(r, { failedLogins: failed, lockedUntil });
  }
  async recordSuccess(_t: string, memberId: string) {
    for (const r of this.records.values()) if (r.memberId === memberId) Object.assign(r, { failedLogins: 0, lockedUntil: null });
  }
}

export const fixedClock = (iso: string) => {
  let t = new Date(iso).getTime();
  return { now: () => new Date(t), advance: (ms: number) => (t += ms) };
};
