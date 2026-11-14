import { RateLimiter, WebSessionService, type IdentityProvider, type Member, type TenancyService, type WebSessionRecord, type WebSessionStore } from '@guling/core';
import type { ServerDeps } from '../src/context.ts';

class MemStore implements WebSessionStore {
  rows = new Map<string, WebSessionRecord & { revoked?: boolean }>();
  async insert(h: string, tenantId: string, memberId: string, expiresAt: Date) {
    this.rows.set(h, { tenantId, memberId, currentSpaceId: null, lastSeenAt: new Date(), expiresAt });
  }
  async lookup(h: string) {
    const r = this.rows.get(h);
    return r && !r.revoked ? r : undefined;
  }
  async touch() {}
  async setSpace(_t: string, h: string, s: string) {
    this.rows.get(h)!.currentSpaceId = s;
  }
  async revoke(_t: string, h: string) {
    this.rows.get(h)!.revoked = true;
  }
  async revokeAllForMember() {}
}

export function stubDeps(): ServerDeps {
  const member: Member = { id: '00000000-0000-4000-8000-000000000001', tenantId: '00000000-0000-4000-8000-0000000000aa', login: 'alice', displayName: 'Alice', tenantRoles: [], platformAdmin: false, status: 'active' };
  const identity: IdentityProvider = {
    authenticate: async (_c, login, password) => (login === 'alice' && password === 'secret-password-1' ? { ok: true, tenantId: member.tenantId, memberId: member.id } : { ok: false, reason: 'invalid-credentials' }),
  };
  const tenancy = {
    principal: async () => ({ tenantId: member.tenantId, memberId: member.id, platformAdmin: false, tenantRoles: [], spaceRoles: new Map(), member }),
    mySpaces: async () => [],
  } as unknown as TenancyService;
  return { identity, loginLimiter: new RateLimiter(100), webSessions: new WebSessionService(new MemStore()), tenancy, sessions: {} as never, approvals: {} as never, console: {} as never, credentials: {} as never, instructions: {} as never, audit: { record: () => undefined }, runtime: {} as never, internalVerifier: {} as never };
}
