import { testSuite } from '@guling/crypto';
import { AuthService, OidcLoginService, RateLimiter, WebSessionService, type IdentityProvider, type Member, type TenancyService, type WebSessionRecord, type WebSessionStore } from '@guling/core';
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
  const member: Member = { id: '00000000-0000-4000-8000-000000000001', tenantId: '00000000-0000-4000-8000-0000000000aa', login: 'alice', displayName: 'Alice', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false };
  const identity: IdentityProvider = {
    authenticate: async (_c, login, password) => (login === 'alice' && password === 'secret-password-1' ? { ok: true, tenantId: member.tenantId, memberId: member.id } : { ok: false, reason: 'invalid-credentials' }),
  };
  const tenancy = {
    principal: async () => ({ tenantId: member.tenantId, memberId: member.id, platformAdmin: false, tenantRoles: [], spaceRoles: new Map(), member }),
    mySpaces: async () => [],
  } as unknown as TenancyService;
  const webSessions = new WebSessionService(new MemStore(), undefined, testSuite());
  const audit = { record: () => undefined };
  const tenants = { byCode: async (code: string) => (code === 'demo' ? { id: member.tenantId, status: 'active' as const } : undefined) };
  const auth = new AuthService({ identity, sessions: webSessions, tenants, members: { getMember: async () => member }, audit });
  const oidc = new OidcLoginService({ providers: new Map(), keys: undefined, tenants, members: {} as never, sessions: webSessions, audit });
  return {
    auth,
    oidc,
    loginLimiter: new RateLimiter(100),
    ssoLimiter: new RateLimiter(100),
    webSessions,
    tenancy,
    sessions: {} as never,
    presets: {} as never,
    plugins: {} as never,
    approvals: {} as never,
    console: {} as never,
    credentials: {} as never,
    instructions: {} as never,
    audit,
    runtime: {} as never,
    access: {} as never,
    archive: {} as never,
    crypto: {} as never,
    // Refuses every token (the internal listener's tests only check that authentication runs first).
    internalVerifier: {
      verify: () => {
        throw new Error('no token accepted');
      },
    } as never,
  };
}
