import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { INTL, SM, type CryptoSuite, testSuite } from '@guling/crypto';
import {
  OidcFailure,
  OidcLoginService,
  WebSessionService,
  openState,
  sealState,
  subjectHmac,
  type AuditEvent,
  type OidcClient,
  type OidcIdentity,
  type SsoMemberRecord,
  type SsoMemberStore,
  type Transactor,
} from '../src/index.ts';
import { MemoryWebSessionStore, fixedClock } from './fakes.ts';

const TENANT = '00000000-0000-4000-8000-0000000000a1';
const ISSUER = 'https://idp.hospital.example/realms/demo';
const REDIRECT = 'https://guling.hospital.example/api/auth/oidc/demo-hospital/callback';
const keys = { stateKey: randomBytes(32), subjectKey: randomBytes(32) };

class MemorySsoStore implements SsoMemberStore {
  rows: SsoMemberRecord[] = [];
  /** Simulates a concurrent first login binding the same member between our read and our bind. */
  raceBinding: { issuer: string; subjectHmac: string } | undefined;
  add(login: string, extra: Partial<SsoMemberRecord> = {}): SsoMemberRecord {
    const r: SsoMemberRecord = { id: `m-${this.rows.length + 1}`, login, status: 'active', ssoEnabled: true, platformAdmin: false, tenantRoles: [], idpIssuer: null, idpSubjectHmac: null, ...extra };
    this.rows.push(r);
    return r;
  }
  async findByFoldedLogin(_t: string, folded: string) {
    return this.rows.filter((r) => r.login.toLowerCase() === folded).map((r) => ({ ...r }));
  }
  async bind(_t: string, memberId: string, issuer: string, hmac: string, alg: 'sha256' | 'sm3' = 'sha256') {
    const m = this.rows.find((r) => r.id === memberId)!;
    if (this.raceBinding !== undefined) {
      Object.assign(m, { idpIssuer: this.raceBinding.issuer, idpSubjectHmac: this.raceBinding.subjectHmac });
      return 'not-bound' as const;
    }
    if (this.rows.some((r) => r.idpIssuer === issuer && r.idpSubjectHmac === hmac)) return 'conflict' as const;
    if (m.idpIssuer !== null || !m.ssoEnabled || m.status !== 'active') return 'not-bound' as const;
    Object.assign(m, { idpIssuer: issuer, idpSubjectHmac: hmac, idpSubjectAlg: alg });
    return 'bound' as const;
  }
  async rebindAlg(_t: string, memberId: string, oldHmac: string, newHmac: string) {
    const m = this.rows.find((r) => r.id === memberId);
    if (m === undefined || (m.idpSubjectAlg ?? 'sha256') !== 'sha256' || m.idpSubjectHmac !== oldHmac) return false;
    Object.assign(m, { idpSubjectHmac: newHmac, idpSubjectAlg: 'sm3' });
    return true;
  }
  async lockForLogin(_t: string, memberId: string) {
    const m = this.rows.find((r) => r.id === memberId);
    return m && { ...m };
  }
}

class FakeClient implements OidcClient {
  identity: OidcIdentity = { issuer: ISSUER, subject: 'sub-1', login: 'alice' };
  failure: OidcFailure | undefined;
  exchanges: { url: URL; checks: { state: string; nonce: string; codeVerifier: string; expectedIssuer: string } }[] = [];
  lastAuthorization: { state: string; nonce: string; codeChallenge: string } | undefined;
  async authorizationUrl(input: { state: string; nonce: string; codeChallenge: string }) {
    this.lastAuthorization = input;
    const u = new URL(`${ISSUER}/protocol/openid-connect/auth`);
    u.searchParams.set('state', input.state);
    return u;
  }
  async exchange(url: URL, checks: { state: string; nonce: string; codeVerifier: string; expectedIssuer: string }) {
    this.exchanges.push({ url, checks });
    if (this.failure) throw this.failure;
    return this.identity;
  }
}

function setup(options: { failAudit?: string; tenantStatus?: 'active' | 'disabled'; suite?: CryptoSuite } = {}) {
  const store = new MemorySsoStore();
  const sessionStore = new MemoryWebSessionStore();
  const client = new FakeClient();
  const clock = fixedClock('2026-11-14T08:00:00Z');
  const events: AuditEvent[] = [];
  const logs: Record<string, unknown>[] = [];
  // Rolls the in-memory state back when fn throws, like the ambient database transaction.
  const tx: Transactor = {
    async inTenant(_t, fn) {
      const members = structuredClone(store.rows);
      const sessions = new Map(sessionStore.rows);
      const n = events.length;
      try {
        return await fn();
      } catch (error) {
        store.rows = members;
        sessionStore.rows = sessions;
        events.length = n;
        throw error;
      }
    },
  };
  const svc = new OidcLoginService({
    providers: new Map([['demo-hospital', { tenantCode: 'demo-hospital', issuer: ISSUER, redirectUri: REDIRECT, client }]]),
    keys,
    tenants: { byCode: async (code) => (code === 'demo-hospital' || code === 'other-hospital' ? { id: TENANT, status: options.tenantStatus ?? 'active' } : undefined) },
    members: store,
    sessions: new WebSessionService(sessionStore, clock, testSuite()),
    audit: {
      record: (e) => {
        if (options.failAudit === e.type) throw new Error('audit down');
        events.push(e);
      },
    },
    tx,
    log: (e) => void logs.push(e),
    clock,
    ...(options.suite === undefined ? {} : { suite: options.suite }),
  });
  /** Runs start and builds the callback query the IdP would send. */
  const begin = async (tenantCode = 'demo-hospital') => {
    const started = await svc.start(tenantCode);
    const state = client.lastAuthorization!.state;
    return { ...started, state, query: `code=abc&state=${encodeURIComponent(state)}&iss=${encodeURIComponent(ISSUER)}&session_state=xyz` };
  };
  return { svc, store, sessionStore, client, clock, events, logs, begin };
}

const types = (events: AuditEvent[]) => events.map((e) => e.type);
const failedReason = (events: AuditEvent[]) => events.filter((e) => e.type === 'auth.login-failed').map((e) => (e.after as { reason: string }).reason);

describe('REQ-TEN-003 单位账号登录：发起与状态 Cookie（规格 016 AC1、AC2）', () => {
  it('REQ-TEN-003 start seals state, nonce, PKCE verifier, tenant and issuer into an AES-GCM cookie scoped to the callback', async () => {
    const { begin, client } = setup();
    const { location, cookie, cookiePath, maxAge } = await begin();
    expect(location.origin).toBe('https://idp.hospital.example');
    expect([cookiePath, maxAge]).toEqual(['/api/auth/oidc/demo-hospital/callback', 600]);
    const sealed = openState(keys.stateKey, cookie)!;
    expect(sealed).toMatchObject({ v: 1, tenantCode: 'demo-hospital', issuer: ISSUER, state: client.lastAuthorization!.state, nonce: client.lastAuthorization!.nonce });
    expect(createHash('sha256').update(sealed.codeVerifier).digest('base64url')).toBe(client.lastAuthorization!.codeChallenge);
    for (const v of [sealed.state, sealed.nonce, sealed.codeVerifier]) expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Nothing secret is readable from the cookie itself.
    expect(cookie).not.toContain(sealed.state);
    expect(openState(randomBytes(32), cookie)).toBeUndefined();
  });

  it('REQ-TEN-003 start refuses unknown tenants, tenants without an IdP, disabled tenants and malformed codes', async () => {
    for (const code of ['nowhere', 'other-hospital', 'BAD CODE', '../x']) await expect(setup().svc.start(code)).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(setup({ tenantStatus: 'disabled' }).svc.start('demo-hospital')).rejects.toMatchObject({ code: 'unauthenticated' });
  });

  it('NFR-SEC-002 a missing, tampered, foreign-key, expired or other-tenant cookie and a wrong or repeated state are refused before the exchange, with a log line and no audit', async () => {
    const { svc, begin, client, events, logs, clock } = setup();
    const { cookie, query, state } = await begin();
    const tampered = `${cookie.slice(0, -2)}${cookie.endsWith('A') ? 'BB' : 'AA'}`;
    const foreign = sealState(randomBytes(32), openState(keys.stateKey, cookie)!);
    const otherTenant = sealState(keys.stateKey, { ...openState(keys.stateKey, cookie)!, tenantCode: 'other-hospital' });
    const cases: [string, string | undefined, string][] = [
      ['demo-hospital', undefined, query],
      ['demo-hospital', tampered, query],
      ['demo-hospital', foreign, query],
      ['demo-hospital', 'v1.not-a-cookie', query],
      ['demo-hospital', otherTenant, query],
      ['other-hospital', cookie, query], // tenant A's cookie on tenant B's callback
      ['demo-hospital', cookie, query.replace(encodeURIComponent(state), 'forged-state')],
      ['demo-hospital', cookie, `${query}&state=${encodeURIComponent(state)}`],
      ['demo-hospital', cookie, query.replace(/state=[^&]+&/, '')],
    ];
    for (const [tenant, c, q] of cases) await expect(svc.finish(tenant, c, q)).rejects.toMatchObject({ code: 'unauthenticated' });
    clock.advance(600_001);
    await expect(svc.finish('demo-hospital', cookie, query)).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(client.exchanges).toEqual([]);
    expect(events).toEqual([]);
    expect(logs.filter((l) => l.event === 'oidc.state-rejected')).toHaveLength(cases.length + 1);
  });
});

describe('REQ-TEN-003 单位账号登录：成员映射与绑定（规格 016 AC3）', () => {
  it('REQ-TEN-003 the first login binds HMAC(issuer, sub), issues a session and audits idp-bound and login in one transaction', async () => {
    const { svc, begin, store, client, events, sessionStore } = setup();
    const alice = store.add('alice');
    const { cookie, query } = await begin();
    const out = await svc.finish('demo-hospital', cookie, query);
    expect(out).toMatchObject({ tenantId: TENANT, memberId: alice.id });
    expect(out.token).toMatch(/^gws_/);
    expect(store.rows[0]).toMatchObject({ idpIssuer: ISSUER, idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-1') });
    expect(types(events)).toEqual(['member.idp-bound', 'auth.login']);
    expect(events[1]).toMatchObject({ actor: alice.id, target: alice.id, after: { method: 'oidc' } });
    expect(sessionStore.rows.size).toBe(1);
    // The callback URL is the configured redirect URI plus the raw query; the checks come from the cookie.
    expect(client.exchanges[0]!.url.href).toBe(`${REDIRECT}?${query}`);
    expect(client.exchanges[0]!.checks).toMatchObject({ expectedIssuer: ISSUER, state: openState(keys.stateKey, cookie)!.state });
    // Second login: same binding, no new idp-bound row.
    const again = await begin();
    await svc.finish('demo-hospital', again.cookie, again.query);
    expect(types(events)).toEqual(['member.idp-bound', 'auth.login', 'auth.login']);
  });

  it('REQ-TEN-003 matches case-insensitively after NFC with ASCII-only folding; other scripts, compatibility forms and ambiguity are refused', async () => {
    const ok = setup();
    ok.store.add('Alice.Wang');
    ok.client.identity = { issuer: ISSUER, subject: 's', login: 'ALICE.wang' };
    const a = await ok.begin();
    expect((await ok.svc.finish('demo-hospital', a.cookie, a.query)).memberId).toBe('m-1');

    for (const login of ['ＡＬＩＣＥ', 'alicé', 'al ice', 'a', 'аlice' /* Cyrillic а */, 'alıce' /* dotless i */]) {
      const s = setup();
      s.store.add('alice');
      s.client.identity = { issuer: ISSUER, subject: 's', login };
      const b = await s.begin();
      await expect(s.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toMatchObject({ code: 'unauthenticated' });
      expect(failedReason(s.events)).toEqual(['claim']);
    }

    const amb = setup();
    amb.store.add('bob');
    amb.store.add('BOB');
    amb.client.identity = { issuer: ISSUER, subject: 's', login: 'Bob' };
    const c = await amb.begin();
    await expect(amb.svc.finish('demo-hospital', c.cookie, c.query)).rejects.toThrow();
    expect(failedReason(amb.events)).toEqual(['not-provisioned']);
    expect(amb.store.rows.every((r) => r.idpIssuer === null)).toBe(true);
  });

  it('REQ-TEN-003 unknown, SSO-disabled, disabled and privileged members are refused and never bound or created', async () => {
    const cases: [string, Partial<SsoMemberRecord> | undefined, string][] = [
      ['nobody', undefined, 'not-provisioned'],
      ['carol', { ssoEnabled: false }, 'not-provisioned'],
      ['dave', { status: 'disabled' }, 'disabled'],
      ['erin', { tenantRoles: ['tenant_admin'] }, 'privileged'],
      ['root', { platformAdmin: true }, 'privileged'],
    ];
    for (const [login, extra, reason] of cases) {
      const s = setup();
      if (extra !== undefined) s.store.add(login, extra);
      s.client.identity = { issuer: ISSUER, subject: 's', login };
      const b = await s.begin();
      await expect(s.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toMatchObject({ code: 'unauthenticated' });
      expect(failedReason(s.events)).toEqual([reason]);
      const failed = s.events[0]!;
      expect(failed).toMatchObject({ actor: 'system', target: TENANT, after: { method: 'oidc', ...(extra === undefined ? {} : { memberId: 'm-1' }) } });
      expect(s.store.rows.every((r) => r.idpIssuer === null)).toBe(true);
      expect(s.sessionStore.rows.size).toBe(0);
    }
  });

  it('REQ-TEN-003 a login racing an SSO switch-off or a promotion is refused at the locked re-read (review M1)', async () => {
    for (const change of [{ ssoEnabled: false }, { tenantRoles: ['tenant_admin'] }, { status: 'disabled' as const }]) {
      const s = setup();
      s.store.add('alice', { idpIssuer: ISSUER, idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-1') });
      // The change commits between the unlocked read and the locked re-read.
      const lock = s.store.lockForLogin.bind(s.store);
      s.store.lockForLogin = async (t, id) => {
        Object.assign(s.store.rows[0]!, change);
        return lock(t, id);
      };
      const b = await s.begin();
      await expect(s.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toThrow();
      expect(s.sessionStore.rows.size).toBe(0);
      expect(types(s.events)).toEqual(['auth.login-failed']);
    }
  });

  it('REQ-TEN-003 a bound member only accepts its own subject; a subject bound to another member is refused', async () => {
    const s = setup();
    s.store.add('alice', { idpIssuer: ISSUER, idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-alice') });
    s.store.add('bob');
    s.client.identity = { issuer: ISSUER, subject: 'sub-mallory', login: 'alice' };
    let b = await s.begin();
    await expect(s.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toThrow();
    // Renamed in the IdP: Alice's subject now claims to be bob.
    s.client.identity = { issuer: ISSUER, subject: 'sub-alice', login: 'bob' };
    b = await s.begin();
    await expect(s.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toThrow();
    expect(failedReason(s.events)).toEqual(['subject-mismatch', 'subject-mismatch']);
    expect(s.store.rows[1]!.idpIssuer).toBeNull();
    expect(s.sessionStore.rows.size).toBe(0);
  });

  it('REQ-TEN-003 of two concurrent first logins only the one whose subject was bound succeeds', async () => {
    const same = setup();
    same.store.add('alice');
    same.store.raceBinding = { issuer: ISSUER, subjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-1') };
    let b = await same.begin();
    expect((await same.svc.finish('demo-hospital', b.cookie, b.query)).memberId).toBe('m-1');
    const other = setup();
    other.store.add('alice');
    other.store.raceBinding = { issuer: ISSUER, subjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-other') };
    b = await other.begin();
    await expect(other.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toThrow();
    expect(failedReason(other.events)).toEqual(['subject-mismatch']);
  });
});

describe('REQ-AUD-001 单位账号登录审计（规格 016 AC2、AC5）', () => {
  it('REQ-AUD-001 adapter failures and IdP errors are audited with their fixed reason codes only', async () => {
    for (const reason of ['iss', 'exchange', 'id-token', 'claim', 'idp-error'] as const) {
      const s = setup();
      s.store.add('alice');
      s.client.failure = new OidcFailure(reason);
      const b = await s.begin();
      await expect(s.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toThrow();
      expect(failedReason(s.events)).toEqual([reason]);
    }
    // An IdP error response or a repeated parameter never reaches the exchange.
    for (const extra of ['&error=access_denied&error_description=secret-description', '&code=again', '&iss=x']) {
      const s = setup();
      const b = await s.begin();
      await expect(s.svc.finish('demo-hospital', b.cookie, `${b.query}${extra}`)).rejects.toThrow();
      expect(s.client.exchanges).toEqual([]);
      expect(failedReason(s.events)).toEqual(['idp-error']);
      expect(JSON.stringify(s.events)).not.toContain('secret-description');
    }
  });

  it('REQ-AUD-001 an audit failure rolls back binding and session and refuses the login', async () => {
    for (const failAudit of ['auth.login', 'member.idp-bound']) {
      const s = setup({ failAudit });
      s.store.add('alice');
      const b = await s.begin();
      await expect(s.svc.finish('demo-hospital', b.cookie, b.query)).rejects.toMatchObject({ code: 'unauthenticated' });
      expect(s.store.rows[0]!.idpIssuer).toBeNull();
      expect(s.sessionStore.rows.size).toBe(0);
      expect(s.events.filter((e) => e.type !== 'auth.login-failed')).toEqual([]);
    }
  });

  it('NFR-SEC-002 audit rows and logs carry no login claim, subject, code, state or nonce', async () => {
    const s = setup();
    s.store.add('alice');
    s.client.identity = { issuer: ISSUER, subject: 'subject-value-123', login: 'alice' };
    const b = await s.begin();
    await s.svc.finish('demo-hospital', b.cookie, b.query);
    s.client.identity = { issuer: ISSUER, subject: 'subject-value-456', login: 'alice' };
    const c = await s.begin();
    await expect(s.svc.finish('demo-hospital', c.cookie, c.query)).rejects.toThrow();
    const text = JSON.stringify([s.events, s.logs]);
    const sealed = openState(keys.stateKey, c.cookie)!;
    for (const secret of ['alice', 'subject-value-123', 'subject-value-456', 'code=abc', sealed.state, sealed.nonce, sealed.codeVerifier]) expect(text, secret).not.toContain(secret);
  });

  it('REQ-TEN-003 a disabled tenant is refused (audited as disabled)', async () => {
    const s = setup();
    const b = await s.begin();
    const disabled = new OidcLoginService({ ...(s.svc as unknown as { deps: ConstructorParameters<typeof OidcLoginService>[0] }).deps, tenants: { byCode: async () => ({ id: TENANT, status: 'disabled' }) } });
    await expect(disabled.finish('demo-hospital', b.cookie, b.query)).rejects.toThrow();
    expect(failedReason(s.events)).toEqual(['disabled']);
  });
});

describe('NFR-SEC-002 状态 Cookie v2.、v1. 在 sm 下被拒、主体 HMAC-SM3 与存量绑定改写（规格 021 AC11）', () => {
  it('sm seals v2. (aead2, HKDF-SM3 subkey); v1. is refused under sm and v2. under intl; tampering is refused', async () => {
    const s = setup({ suite: SM });
    const { cookie } = await s.begin();
    expect(cookie.startsWith('v2.')).toBe(true);
    expect(openState(keys.stateKey, cookie, SM)).toMatchObject({ tenantCode: 'demo-hospital' });
    expect(openState(keys.stateKey, cookie, INTL)).toBeUndefined();
    const v1 = sealState(keys.stateKey, openState(keys.stateKey, cookie, SM)!, INTL);
    expect(openState(keys.stateKey, v1, SM)).toBeUndefined();
    const raw = Buffer.from(cookie.slice(3), 'base64url');
    raw[20]! ^= 1;
    expect(openState(keys.stateKey, `v2.${raw.toString('base64url')}`, SM)).toBeUndefined();
    expect(openState(randomBytes(32), cookie, SM)).toBeUndefined();
  });

  it('a first SSO login under sm binds HMAC-SM3 with alg sm3', async () => {
    const s = setup({ suite: SM });
    s.store.add('alice');
    const c = await s.begin();
    expect(await s.svc.finish('demo-hospital', c.cookie, c.query)).toMatchObject({ memberId: 'm-1' });
    expect(s.store.rows[0]).toMatchObject({ idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-1', 'sm3'), idpSubjectAlg: 'sm3' });
    expect(subjectHmac(keys.subjectKey, ISSUER, 'sub-1', 'sm3')).not.toBe(subjectHmac(keys.subjectKey, ISSUER, 'sub-1'));
  });

  it('an existing sha256 binding is rewritten to sm3 on the next login (audited); a different subject is refused, nothing rewritten', async () => {
    const s = setup({ suite: SM });
    s.store.add('alice', { idpIssuer: ISSUER, idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-1'), idpSubjectAlg: 'sha256' });
    const c = await s.begin();
    expect(await s.svc.finish('demo-hospital', c.cookie, c.query)).toMatchObject({ memberId: 'm-1' });
    expect(s.store.rows[0]).toMatchObject({ idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-1', 'sm3'), idpSubjectAlg: 'sm3' });
    expect(types(s.events)).toContain('member.idp-rebound');
    const o = setup({ suite: SM });
    o.store.add('alice', { idpIssuer: ISSUER, idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-other'), idpSubjectAlg: 'sha256' });
    const d = await o.begin();
    await expect(o.svc.finish('demo-hospital', d.cookie, d.query)).rejects.toThrow();
    expect(o.store.rows[0]).toMatchObject({ idpSubjectAlg: 'sha256', idpSubjectHmac: subjectHmac(keys.subjectKey, ISSUER, 'sub-other') });
  });
});
