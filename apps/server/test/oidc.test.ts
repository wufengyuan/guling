// Spec 016 AC1, AC2, AC4 against an in-process fake IdP (real HTTP, real openid-client, ID tokens signed with jose).
import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { OidcLoginService, RateLimiter, openState, sealState, type AuditEvent, type OidcProvider } from '@guling/core';
import { buildApp } from '../src/app.ts';
import type { OidcProviderConfig } from '../src/config.ts';
import { OpenIdClientAdapter } from '../src/oidc-client.ts';
import { MemorySsoStore, startFakeIdp, type FakeIdp, type IdTokenOptions } from './fake-idp.ts';
import { stubDeps } from './stubs.ts';

const TENANTS: Record<string, string> = {
  'demo-hospital': '00000000-0000-4000-8000-0000000000a1',
  'other-hospital': '00000000-0000-4000-8000-0000000000b2',
  'bad-issuer': '00000000-0000-4000-8000-0000000000c3',
  'bad-origin': '00000000-0000-4000-8000-0000000000c4',
  'no-rfc9207': '00000000-0000-4000-8000-0000000000c5',
};
const REALMS: Record<string, string> = { 'demo-hospital': 'demo', 'other-hospital': 'other', 'bad-issuer': 'r-issuer', 'bad-origin': 'r-origin', 'no-rfc9207': 'r-iss' };
const DOCTOR = { sub: 'sub-doctor-7f3a', preferred_username: 'sso-doctor', email: 'doctor@hospital.example', email_verified: true };
const FAILED = '/login?error=sso-failed';

let idp: FakeIdp;
beforeAll(async () => {
  idp = await startFakeIdp();
  idp.overrides.set('r-issuer', { issuer: 'http://localhost:1/realms/someone-else' });
  idp.overrides.set('r-origin', { tokenEndpoint: `http://localhost:${idp.port}/realms/r-origin/protocol/openid-connect/token` });
  idp.overrides.set('r-iss', { issParameterSupported: false });
});
afterAll(async () => idp?.close());

interface Harness {
  app: FastifyInstance;
  audit: AuditEvent[];
  logs: string[];
  store: MemorySsoStore;
  keys: { stateKey: Buffer; subjectKey: Buffer };
  advance(ms: number): void;
  cookieName: string;
}

async function harness(options: { cookieSecure?: boolean; ssoLimiter?: RateLimiter } = {}): Promise<Harness> {
  const deps = stubDeps();
  const audit: AuditEvent[] = [];
  const logs: string[] = [];
  const log = (e: Record<string, unknown>) => void logs.push(JSON.stringify(e));
  const store = new MemorySsoStore();
  store.add('sso-doctor');
  let offset = 0;
  const keys = { stateKey: randomBytes(32), subjectKey: randomBytes(32) };
  const providers = new Map<string, OidcProvider>();
  for (const [tenantCode, realm] of Object.entries(REALMS)) {
    const cfg: OidcProviderConfig = {
      tenantCode,
      issuer: idp.issuer(realm),
      discoveryUrl: idp.discoveryUrl(realm),
      clientId: 'guling',
      clientSecret: idp.clientSecret,
      loginClaim: 'preferred_username',
      redirectUri: `http://127.0.0.1:18080/api/auth/oidc/${tenantCode}/callback`,
      passwordLogin: true,
    };
    providers.set(tenantCode, { tenantCode, issuer: cfg.issuer, redirectUri: cfg.redirectUri, client: new OpenIdClientAdapter(cfg, { allowInsecure: true, log }) });
  }
  deps.oidc = new OidcLoginService({
    providers,
    keys,
    tenants: { byCode: async (code) => (TENANTS[code] === undefined ? undefined : { id: TENANTS[code]!, status: 'active' }) },
    members: store,
    sessions: deps.webSessions,
    audit: { record: (e) => void audit.push(e) },
    log,
    clock: { now: () => new Date(Date.now() + offset) },
  });
  if (options.ssoLimiter) deps.ssoLimiter = options.ssoLimiter;
  const stream = new Writable({ write: (chunk, _e, cb) => (logs.push(chunk.toString()), cb()) });
  const app = await buildApp(deps, { cookieSecure: options.cookieSecure ?? false, logLevel: 'trace', logStream: stream });
  return { app, audit, logs, store, keys, advance: (ms) => (offset += ms), cookieName: options.cookieSecure ? '__Secure-guling_oidc' : 'guling_oidc' };
}

const start = (h: Harness, tenant = 'demo-hospital') => h.app.inject({ method: 'GET', url: `/api/auth/oidc/${tenant}/start` });
const stateOf = (h: Harness, res: LightMyRequestResponse) => res.cookies.find((c) => c.name === h.cookieName)!;
const callback = (h: Harness, query: string, cookie: string | undefined, tenant = 'demo-hospital') =>
  h.app.inject({ method: 'GET', url: `/api/auth/oidc/${tenant}/callback?${query}`, headers: cookie === undefined ? {} : { cookie: `${h.cookieName}=${cookie}` } });

/** Start, play the IdP, and call back. */
async function login(h: Harness, options: { user?: Record<string, unknown>; token?: IdTokenOptions; iss?: string | null; extra?: string; tenant?: string; callbackTenant?: string } = {}) {
  const s = await start(h, options.tenant);
  expect(s.statusCode).toBe(302);
  const query = idp.authorize(s.headers.location as string, options.user ?? DOCTOR, { ...(options.token ? { token: options.token } : {}), ...(options.iss !== undefined ? { iss: options.iss } : {}), ...(options.extra ? { extra: options.extra } : {}) });
  const res = await callback(h, query, stateOf(h, s).value, options.callbackTenant ?? options.tenant);
  return { start: s, query, res, cookie: stateOf(h, s).value };
}

const failedReasons = (h: Harness) => h.audit.filter((e) => e.type === 'auth.login-failed').map((e) => (e.after as { reason: string }).reason);
const sessionCookie = (res: LightMyRequestResponse) => res.cookies.find((c) => c.name === 'guling_session');

describe('REQ-TEN-003 单位账号登录发起（规格 016 AC1）', () => {
  it('REQ-TEN-003 redirects to the IdP with code + PKCE S256, query response mode and a sealed, path-scoped Lax cookie', async () => {
    const h = await harness();
    const res = await start(h);
    expect(res.statusCode).toBe(302);
    const loc = new URL(res.headers.location as string);
    expect(`${loc.origin}${loc.pathname}`).toBe(`http://localhost:${idp.port}/realms/demo/protocol/openid-connect/auth`);
    expect(Object.fromEntries(['response_type', 'response_mode', 'scope', 'code_challenge_method', 'client_id', 'redirect_uri'].map((k) => [k, loc.searchParams.get(k)]))).toEqual({
      response_type: 'code',
      response_mode: 'query',
      scope: 'openid',
      code_challenge_method: 'S256',
      client_id: 'guling',
      redirect_uri: 'http://127.0.0.1:18080/api/auth/oidc/demo-hospital/callback',
    });
    for (const k of ['state', 'nonce', 'code_challenge']) expect(loc.searchParams.get(k)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const c = stateOf(h, res);
    expect(c).toMatchObject({ name: 'guling_oidc', httpOnly: true, sameSite: 'Lax', path: '/api/auth/oidc/demo-hospital/callback', maxAge: 600 });
    expect(c.secure).toBeFalsy();
    expect(openState(h.keys.stateKey, c.value)).toMatchObject({ tenantCode: 'demo-hospital', issuer: idp.issuer('demo'), state: loc.searchParams.get('state'), nonce: loc.searchParams.get('nonce') });
    await h.app.close();
  });

  it('REQ-TEN-003 secure cookies use the __Secure- prefix and the Secure attribute', async () => {
    const h = await harness({ cookieSecure: true });
    expect(stateOf(h, await start(h))).toMatchObject({ name: '__Secure-guling_oidc', secure: true, httpOnly: true, sameSite: 'Lax' });
    await h.app.close();
  });

  it('REQ-TEN-003 unknown tenants, malformed codes and rate limiting redirect to the login page with a fixed code, never JSON', async () => {
    const h = await harness({ ssoLimiter: new RateLimiter(2, 1e-9) });
    for (const url of ['/api/auth/oidc/nowhere/start', '/api/auth/oidc/BAD_CODE/start', '/api/auth/oidc/%E0%A4%A/start', '/api/auth/oidc/%E0%A4%A/callback?code=x']) {
      const res = await h.app.inject({ method: 'GET', url });
      expect([res.statusCode, res.headers.location, res.body], url).toEqual([302, FAILED, '']);
    }
    // One token used above: malformed codes fail the OpenAPI pattern and malformed URLs fail parsing before the route
    // (both still redirect); the second start passes, the third is limited.
    expect((await start(h)).headers.location).toContain('/protocol/openid-connect/auth');
    for (const res of [await start(h), await callback(h, 'code=x&state=y', undefined)]) expect([res.statusCode, res.headers.location, res.body]).toEqual([302, FAILED, '']);
    // The password login keeps its own bucket.
    expect((await h.app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } })).statusCode).toBe(200);
    await h.app.close();
  });

  it('NFR-SEC-002 discovery is refused unless the issuer matches, back-channel endpoints share the discovery origin and RFC 9207 is declared; failures are cached for 30 s', async () => {
    const h = await harness();
    for (const tenant of ['bad-issuer', 'bad-origin', 'no-rfc9207']) {
      expect((await start(h, tenant)).headers.location).toBe(FAILED);
      expect((await start(h, tenant)).headers.location).toBe(FAILED);
      expect(idp.discoveries.get(REALMS[tenant]!)).toBe(1); // second attempt answered from the negative cache
    }
    const alerts = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'oidc.discovery-failed');
    expect(alerts.map((a) => [a.tenantCode, a.problem])).toEqual([
      ['bad-issuer', 'issuer'],
      ['bad-origin', 'origin'],
      ['no-rfc9207', 'rfc9207'],
    ]);
    await h.app.close();
  });
});

describe('REQ-TEN-003 单位账号登录回调（规格 016 AC2、AC4）', () => {
  it('REQ-TEN-003 a valid callback binds the member, issues the session cookie, clears the state cookie and redirects to the workbench', async () => {
    const h = await harness();
    const { res } = await login(h);
    expect([res.statusCode, res.headers.location]).toEqual([302, '/']);
    expect(sessionCookie(res)).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });
    expect(res.cookies.find((c) => c.name === h.cookieName)).toMatchObject({ value: '', path: '/api/auth/oidc/demo-hospital/callback' });
    expect(h.audit.map((e) => e.type)).toEqual(['member.idp-bound', 'auth.login']);
    expect(h.store.rows[0]!.idpIssuer).toBe(idp.issuer('demo'));
    const me = await h.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: `guling_session=${sessionCookie(res)!.value}` } });
    expect(me.statusCode).toBe(200);
    await h.app.close();
  });

  it('NFR-SEC-002 every ID token defect is refused: signature, alg none / HS256, unknown kid, iss, aud, nonce, expiry beyond 30 s', async () => {
    const h = await harness();
    const cases: IdTokenOptions[] = [
      { attack: 'tampered' },
      { attack: 'none' },
      { attack: 'HS256' },
      { attack: 'unknown-kid' },
      { iss: 'http://localhost:1/realms/demo' },
      { aud: 'another-client' },
      { nonce: 'replayed-nonce' },
      { expIn: -45 },
    ];
    for (const token of cases) {
      const { res } = await login(h, { token });
      expect([res.statusCode, res.headers.location, sessionCookie(res)?.value ?? ''], JSON.stringify(token)).toEqual([302, FAILED, '']);
    }
    expect(failedReasons(h)).toEqual(cases.map(() => 'id-token'));
    // Within the 30 s clock tolerance the token is still accepted.
    expect((await login(h, { token: { expIn: -10 } })).res.headers.location).toBe('/');
    await h.app.close();
  });

  it('NFR-SEC-002 RFC 9207 iss, IdP errors, repeated parameters and a failed exchange are refused with their reason codes', async () => {
    const h = await harness();
    expect((await login(h, { iss: null })).res.headers.location).toBe(FAILED);
    expect((await login(h, { iss: 'http://localhost:1/realms/demo' })).res.headers.location).toBe(FAILED);
    expect((await login(h, { extra: '&error=access_denied&error_description=leaked-idp-description' })).res.headers.location).toBe(FAILED);
    expect((await login(h, { extra: '&code=second-code' })).res.headers.location).toBe(FAILED);
    // Valid state and iss but the token endpoint refuses the code (here: a code the IdP never issued).
    const s = await start(h);
    const forged = idp.authorize(s.headers.location as string, DOCTOR).replace(/code=[^&]+/, 'code=never-issued');
    expect((await callback(h, forged, stateOf(h, s).value)).headers.location).toBe(FAILED);
    expect(failedReasons(h)).toEqual(['iss', 'iss', 'idp-error', 'idp-error', 'exchange']);
    expect(h.store.rows[0]!.idpIssuer).toBeNull();
    await h.app.close();
  });

  it('NFR-SEC-002 a replayed callback fails: the IdP code is one-time', async () => {
    const h = await harness();
    const first = await login(h);
    expect(first.res.headers.location).toBe('/');
    const replay = await callback(h, first.query, first.cookie);
    expect([replay.headers.location, sessionCookie(replay)?.value ?? '']).toEqual([FAILED, '']);
    expect(failedReasons(h)).toEqual(['exchange']);
    await h.app.close();
  });

  it("NFR-SEC-002 tenant A's state cookie on tenant B's callback is refused before any exchange (IdP mix-up)", async () => {
    const h = await harness();
    const a = await start(h, 'demo-hospital');
    const query = idp.authorize(a.headers.location as string, DOCTOR);
    const res = await callback(h, query, stateOf(h, a).value, 'other-hospital');
    expect(res.headers.location).toBe(FAILED);
    // State failures are logged, not audited (the tenant is not trusted yet).
    expect(h.audit).toEqual([]);
    expect(h.logs.filter((l) => l.includes('oidc.state-rejected'))).toHaveLength(1);
    // Even a valid B cookie carrying A's state (it would take the state key to make one) fails on RFC 9207: the
    // response comes from A's issuer.
    const b = await start(h, 'other-hospital');
    const sealedB = openState(h.keys.stateKey, stateOf(h, b).value)!;
    const mixed = sealState(h.keys.stateKey, { ...sealedB, state: new URL(a.headers.location as string).searchParams.get('state')! });
    expect((await callback(h, query, mixed, 'other-hospital')).headers.location).toBe(FAILED);
    expect(failedReasons(h)).toEqual(['iss']);
    await h.app.close();
  });

  it('NFR-SEC-002 a missing, tampered, expired or foreign-key cookie and a wrong state are refused', async () => {
    const h = await harness();
    const s = await start(h);
    const query = idp.authorize(s.headers.location as string, DOCTOR);
    const cookie = stateOf(h, s).value;
    const sealed = openState(h.keys.stateKey, cookie)!;
    for (const c of [undefined, `${cookie.slice(0, -3)}xyz`, sealState(randomBytes(32), sealed), sealState(h.keys.stateKey, { ...sealed, state: 'other-state' })]) {
      expect((await callback(h, query, c)).headers.location).toBe(FAILED);
    }
    h.advance(601_000);
    expect((await callback(h, query, cookie)).headers.location).toBe(FAILED);
    expect(h.audit).toEqual([]);
    await h.app.close();
  });

  it('NFR-SEC-002 tokens, codes, the PKCE verifier, the client secret, state, nonce and claims appear 0 times in logs, callback responses and audit', async () => {
    const h = await harness();
    const ok = await login(h);
    const bad = await login(h, { token: { attack: 'tampered' } });
    const err = await login(h, { extra: '&error=access_denied&error_description=leaked-idp-description' });
    const replay = await callback(h, ok.query, ok.cookie);
    const responses = [ok.res, bad.res, err.res, replay].map((r) => JSON.stringify({ headers: r.headers, body: r.body }));
    const text = [...h.logs, ...responses, JSON.stringify(h.audit)].join('\n');
    const sealed = [ok, bad, err].map((x) => openState(h.keys.stateKey, x.cookie)!);
    const secrets = [
      ...idp.issued,
      idp.clientSecret,
      ...sealed.flatMap((s) => [s.state, s.nonce, s.codeVerifier]),
      DOCTOR.sub,
      DOCTOR.preferred_username,
      DOCTOR.email,
      'leaked-idp-description',
      'fake-session-state',
    ];
    expect(idp.issued.length).toBeGreaterThan(4);
    for (const secret of secrets) expect(text.includes(secret), secret.slice(0, 12)).toBe(false);
    // The request log keeps the callback path only.
    expect(h.logs.some((l) => l.includes('/api/auth/oidc/demo-hospital/callback'))).toBe(true);
    await h.app.close();
  });
});
