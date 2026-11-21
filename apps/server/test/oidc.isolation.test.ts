// Spec 016 AC3, AC5, AC6 against the compose PostgreSQL and an in-process fake IdP: member mapping and binding,
// audit in the same transaction, the member SSO switch and promotion. Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { DomainError, RateLimiter, type AuditSink, type SsoMemberStore } from '@guling/core';
import { Database, PgAuditSink, PgSsoMemberStore } from '@guling/db';
import { FakeKernelAdapter, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { OidcProviderConfig } from '../src/config.ts';
import { startFakeIdp, type FakeIdp } from './fake-idp.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';
import { localTestLauncher } from './local-launcher.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `sso-a-${suffix}`, admin: 'root', password: 'root-password-A1', realm: 'a' };
const B = { code: `sso-b-${suffix}`, admin: 'root', password: 'root-password-B1', realm: 'b' };
const FAILED = '/login?error=sso-failed';
let app: FastifyInstance;
let idp: FakeIdp;
let owner: Database;
let sim: SimModelServer;
let tools: ContractToolServer;
let close: () => Promise<void>;
const tenant: Record<string, string> = {};
const failing = new Set<string>();

/** Test barrier inside the SSO login transaction (review M1): pauses after the member read or after the locked re-read. */
const gate: { at?: 'find' | 'lock'; reach?: () => Promise<void> } = {};
function arm(at: 'find' | 'lock'): { reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  let release!: () => void;
  const reachedP = new Promise<void>((r) => (reached = r));
  const releaseP = new Promise<void>((r) => (release = r));
  gate.at = at;
  gate.reach = async () => {
    gate.at = undefined;
    reached();
    await releaseP;
  };
  return { reached: reachedP, release };
}
const gatedStore = (real: SsoMemberStore): SsoMemberStore => ({
  findByFoldedLogin: async (t, l) => {
    const rows = await real.findByFoldedLogin(t, l);
    if (gate.at === 'find') await gate.reach!();
    return rows;
  },
  bind: (t, m, i, h, a) => real.bind(t, m, i, h, a),
  rebindAlg: (t, m, o, n) => real.rebindAlg(t, m, o, n),
  lockForLogin: async (t, m) => {
    const row = await real.lockForLogin(t, m);
    if (gate.at === 'lock') await gate.reach!();
    return row;
  },
});

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (tenantCode: string, l: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } });
const me = (cookie: string) => app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });

beforeAll(async () => {
  idp = await startFakeIdp();
  const config = localDbConfig();
  tenant.A = (await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password, ssoMember: 'sso-doctor' })).tenantId;
  tenant.B = (await bootstrap(config, { tenantCode: B.code, tenantName: 'B', admin: B.admin, password: B.password })).tenantId;
  owner = new Database(config);
  sim = await startSimModel();
  tools = await startToolServer();
  const provider = (t: typeof A, loginClaim: OidcProviderConfig['loginClaim']): OidcProviderConfig => ({
    tenantCode: t.code,
    issuer: idp.issuer(t.realm),
    discoveryUrl: idp.discoveryUrl(t.realm),
    clientId: 'guling',
    clientSecret: idp.clientSecret,
    loginClaim,
    redirectUri: `http://127.0.0.1:18080/api/auth/oidc/${t.code}/callback`,
    passwordLogin: true,
  });
  const { db, deps } = composeServices(
    { appUrl: config.appUrl },
    {
      hosts: { '1.0.0': 'local' },
      hostSecret: '',
      modelGatewayUrl: sim.url,
      workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')),
      ...busRuntime(testKeys(), { mcp: 1, mcpNonprod: 1, dataPlaneInternal: 1, serverInternal: 1 }),
      toolBusUrl: tools.url,
      adapterFor: () => new FakeKernelAdapter(),
      oidc: { providers: [provider(A, 'preferred_username'), provider(B, 'email')], stateKey: randomBytes(32), subjectKey: randomBytes(32), allowInsecure: true },
    },
    () => undefined,
    localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-fake-instances-'))),
    {
      ssoMembers: (database) => gatedStore(new PgSsoMemberStore(database)),
      audit: (database): AuditSink => {
        const real = new PgAuditSink(database);
        return {
          record: async (e) => {
            if (failing.has(e.type)) throw new DomainError('unavailable', '审计暂不可用');
            await real.record(e);
          },
        };
      },
    },
  );
  deps.loginLimiter = new RateLimiter(1000);
  deps.ssoLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  close = async () => {
    await app.close();
    await deps.runtime.pool.shutdown();
    await db.close();
    await owner.close();
    await sim.close();
    await tools.close();
    await idp.close();
  };
});
afterAll(async () => close?.());

/** Full SSO round trip; returns the callback response. */
async function sso(t: typeof A, user: Record<string, unknown>): Promise<LightMyRequestResponse> {
  const s = await app.inject({ method: 'GET', url: `/api/auth/oidc/${t.code}/start` });
  expect(s.statusCode).toBe(302);
  const state = s.cookies.find((c) => c.name === 'guling_oidc')!;
  const query = idp.authorize(s.headers.location as string, user);
  return app.inject({ method: 'GET', url: `/api/auth/oidc/${t.code}/callback?${query}`, headers: { cookie: `guling_oidc=${state.value}` } });
}

const member = async (tenantId: string, name: string) =>
  (
    await owner.withOwner((tx) =>
      tx.query<{ id: string; sso_enabled: boolean; idp_issuer: string | null; idp_subject_hmac: string | null; password_hash: string | null; tenant_roles: string[] }>(
        'select id, sso_enabled, idp_issuer, idp_subject_hmac, password_hash, tenant_roles from members where tenant_id = $1 and login = $2',
        [tenantId, name],
      ),
    )
  ).rows[0]!;
const auditRows = async (tenantId: string, type: string) =>
  (await owner.withOwner((tx) => tx.query<{ actor: string; target: string; payload: string }>('select actor, target, payload from audit_events where tenant_id = $1 and type = $2 order by seq', [tenantId, type]))).rows.map((r) => ({
    actor: r.actor,
    target: r.target,
    ...(JSON.parse(r.payload) as { before?: Record<string, unknown>; after?: Record<string, unknown> }),
  }));
const lastFailure = async (tenantId: string) => (await auditRows(tenantId, 'auth.login-failed')).at(-1)?.after;

async function adminOf(t: typeof A): Promise<string> {
  return cookieOf(await login(t.code, t.admin, t.password));
}
/** Creates a member (no password) and switches SSO on through the API. */
async function ssoMember(t: typeof A, name: string, enable = true): Promise<string> {
  const admin = await adminOf(t);
  const created = await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: admin }, payload: { login: name, displayName: name } });
  expect(created.statusCode, created.body).toBe(201);
  expect(created.json().ssoEnabled).toBe(false);
  if (enable) {
    const res = await app.inject({ method: 'PUT', url: `/api/admin/members/${created.json().id}/sso`, headers: { cookie: admin }, payload: { enabled: true } });
    expect([res.statusCode, res.json().ssoEnabled]).toEqual([200, true]);
  }
  return created.json().id as string;
}

describe('REQ-TEN-003 单位账号登录的成员映射与绑定（规格 016 AC3，真实数据库）', () => {
  it('REQ-TEN-003 the bootstrapped demo member is passwordless and SSO-enabled; its first login binds, later logins reuse the binding', async () => {
    const before = await member(tenant.A!, 'sso-doctor');
    expect(before).toMatchObject({ sso_enabled: true, password_hash: null, tenant_roles: [], idp_issuer: null });
    expect((await login(A.code, 'sso-doctor', 'anything-at-all')).statusCode).toBe(401);
    const res = await sso(A, { sub: 'sub-doctor', preferred_username: 'sso-doctor' });
    expect([res.statusCode, res.headers.location]).toEqual([302, '/']);
    expect((await me(cookieOf(res))).json().member).toMatchObject({ login: 'sso-doctor', ssoEnabled: true });
    const bound = await member(tenant.A!, 'sso-doctor');
    expect(bound.idp_issuer).toBe(idp.issuer('a'));
    expect(bound.idp_subject_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(bound.idp_subject_hmac).not.toContain('sub-doctor');
    // Case variants of the login name map to the same member; the binding is not repeated.
    expect((await sso(A, { sub: 'sub-doctor', preferred_username: 'SSO-Doctor' })).headers.location).toBe('/');
    expect(await auditRows(tenant.A!, 'member.idp-bound')).toEqual([{ actor: bound.id, target: bound.id, after: { issuer: idp.issuer('a') } }]);
    expect((await auditRows(tenant.A!, 'auth.login')).filter((r) => r.actor === bound.id).map((r) => r.after)).toEqual([{ method: 'oidc' }, { method: 'oidc' }]);
  });

  it('REQ-TEN-003 another subject with a bound login, or a bound subject with another login, is refused', async () => {
    await sso(A, { sub: 'sub-doctor', preferred_username: 'sso-doctor' });
    expect((await sso(A, { sub: 'sub-mallory', preferred_username: 'sso-doctor' })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toMatchObject({ method: 'oidc', reason: 'subject-mismatch' });
    // The doctor renamed in the IdP to an unbound SSO member's name: the subject is already bound (unique constraint).
    await ssoMember(A, 'sso-nurse');
    expect((await sso(A, { sub: 'sub-doctor', preferred_username: 'sso-nurse' })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toMatchObject({ reason: 'subject-mismatch' });
    expect((await member(tenant.A!, 'sso-nurse')).idp_issuer).toBeNull();
  });

  it('REQ-TEN-003 compatibility forms, other scripts and unverified email are refused (claim); a verified email maps', async () => {
    expect((await sso(A, { sub: 'sub-x', preferred_username: 'ｓｓｏ-doctor' })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toMatchObject({ reason: 'claim' });
    const id = await ssoMember(B, 'doc.b@hospital.example');
    expect((await sso(B, { sub: 'sub-b', email: 'doc.b@hospital.example', email_verified: false })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.B!)).toMatchObject({ reason: 'claim' });
    expect((await sso(B, { sub: 'sub-b', preferred_username: 'doc.b@hospital.example' })).headers.location).toBe(FAILED); // B maps email only
    const ok = await sso(B, { sub: 'sub-b', email: 'Doc.B@hospital.example', email_verified: true });
    expect(ok.headers.location).toBe('/');
    expect((await me(cookieOf(ok))).json().member.id).toBe(id);
  });

  it('REQ-TEN-003 SSO-disabled, disabled and privileged members are refused and never bound', async () => {
    await ssoMember(A, 'plain-member', false);
    expect((await sso(A, { sub: 'sub-plain', preferred_username: 'plain-member' })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toMatchObject({ reason: 'not-provisioned', memberId: expect.any(String) });
    const gone = await ssoMember(A, 'gone-member');
    await app.inject({ method: 'PUT', url: `/api/admin/members/${gone}/status`, headers: { cookie: await adminOf(A) }, payload: { status: 'disabled' } });
    expect((await sso(A, { sub: 'sub-gone', preferred_username: 'gone-member' })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toMatchObject({ reason: 'disabled', memberId: gone });
    expect((await sso(A, { sub: 'sub-root', preferred_username: 'root' })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toMatchObject({ reason: 'privileged' });
    expect((await sso(A, { sub: 'sub-none', preferred_username: `nobody-${suffix}` })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toEqual({ method: 'oidc', reason: 'not-provisioned' });
    for (const l of ['plain-member', 'gone-member', 'root']) expect((await member(tenant.A!, l)).idp_issuer).toBeNull();
  });

  it("REQ-TEN-003 another tenant's IdP cannot log into this tenant's members", async () => {
    // Tenant B's IdP names A's member: looked up in B only.
    expect((await sso(B, { sub: 'sub-doctor', email: 'sso-doctor', email_verified: true })).headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.B!)).toMatchObject({ reason: 'not-provisioned' });
    // B's authorization response (iss of B) on A's callback with A's cookie: RFC 9207 mismatch.
    const s = await app.inject({ method: 'GET', url: `/api/auth/oidc/${A.code}/start` });
    const query = idp.authorize(s.headers.location as string, { sub: 'sub-doctor', preferred_username: 'sso-doctor' }, { iss: idp.issuer('b') });
    const res = await app.inject({ method: 'GET', url: `/api/auth/oidc/${A.code}/callback?${query}`, headers: { cookie: `guling_oidc=${s.cookies.find((c) => c.name === 'guling_oidc')!.value}` } });
    expect(res.headers.location).toBe(FAILED);
    expect(await lastFailure(tenant.A!)).toMatchObject({ reason: 'iss' });
  });

  it('REQ-TEN-003 of two concurrent first logins with different subjects exactly one binds', async () => {
    await ssoMember(A, 'twin-member');
    const results = await Promise.all([sso(A, { sub: 'sub-twin-1', preferred_username: 'twin-member' }), sso(A, { sub: 'sub-twin-2', preferred_username: 'twin-member' })]);
    expect(results.map((r) => r.headers.location).toSorted()).toEqual(['/', FAILED]);
    const winner = results.findIndex((r) => r.headers.location === '/');
    // The binding is the winner's: the winner logs in again, the loser stays out.
    expect((await sso(A, { sub: `sub-twin-${winner + 1}`, preferred_username: 'twin-member' })).headers.location).toBe('/');
    expect((await sso(A, { sub: `sub-twin-${2 - winner}`, preferred_username: 'twin-member' })).headers.location).toBe(FAILED);
  });
});

describe('REQ-AUD-001 单位账号登录审计与事务（规格 016 AC5，真实数据库）', () => {
  it('REQ-AUD-001 an audit failure rolls back the binding and the session', async () => {
    await ssoMember(A, 'audit-member');
    const sessions = async () => (await owner.withOwner((tx) => tx.query("select 1 from web_sessions s join members m on m.id = s.member_id where m.login = 'audit-member' and s.tenant_id = $1", [tenant.A]))).rowCount;
    for (const type of ['auth.login', 'member.idp-bound']) {
      failing.add(type);
      try {
        const res = await sso(A, { sub: 'sub-audit', preferred_username: 'audit-member' });
        expect([res.headers.location, res.cookies.some((c) => c.name === 'guling_session' && c.value !== '')]).toEqual([FAILED, false]);
      } finally {
        failing.clear();
      }
      expect((await member(tenant.A!, 'audit-member')).idp_issuer).toBeNull();
      expect(await sessions()).toBe(0);
    }
    expect((await sso(A, { sub: 'sub-audit', preferred_username: 'audit-member' })).headers.location).toBe('/');
    expect((await member(tenant.A!, 'audit-member')).idp_issuer).toBe(idp.issuer('a'));
  });
});

describe('REQ-TEN-003 成员单点登录开关（规格 016 AC6，真实数据库）', () => {
  it('REQ-TEN-003 switching SSO off clears the binding and revokes web sessions and kernel credentials in the same transaction; re-enabling needs a new binding', async () => {
    const admin = await adminOf(A);
    const id = await ssoMember(A, 'switch-member');
    const space = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: admin }, payload: { name: `单点-${suffix}` } })).json().id as string;
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${space}/kernel`, headers: { cookie: admin }, payload: { kernelVersion: '1.0.0' } });
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${space}/members/${id}`, headers: { cookie: admin }, payload: { roles: ['member'] } });
    const cookie = cookieOf(await sso(A, { sub: 'sub-switch', preferred_username: 'switch-member' }));
    const session = await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId: space, purpose: 'clinical' } });
    expect(session.statusCode, session.body).toBe(201);
    const liveCredentials = async () => (await owner.withOwner((tx) => tx.query('select 1 from kernel_credentials where tenant_id = $1 and member_id = $2 and revoked_at is null', [tenant.A, id]))).rowCount;
    expect(await liveCredentials()).toBeGreaterThan(0);

    const off = await app.inject({ method: 'PUT', url: `/api/admin/members/${id}/sso`, headers: { cookie: admin }, payload: { enabled: false } });
    expect([off.statusCode, off.json().ssoEnabled]).toEqual([200, false]);
    expect((await me(cookie)).statusCode).toBe(401);
    expect(await liveCredentials()).toBe(0);
    expect(await member(tenant.A!, 'switch-member')).toMatchObject({ sso_enabled: false, idp_issuer: null, idp_subject_hmac: null });
    expect((await auditRows(tenant.A!, 'member.sso-changed')).filter((r) => r.target === id).map((r) => [r.before, r.after])).toEqual([
      [{ ssoEnabled: false }, { ssoEnabled: true, bindingCleared: false, reason: 'admin' }],
      [{ ssoEnabled: true }, { ssoEnabled: false, bindingCleared: true, reason: 'admin' }],
    ]);
    expect((await sso(A, { sub: 'sub-switch', preferred_username: 'switch-member' })).headers.location).toBe(FAILED);
    // Re-enabled: a new first login binds again (here another subject, which is accepted because the binding was cleared).
    await app.inject({ method: 'PUT', url: `/api/admin/members/${id}/sso`, headers: { cookie: admin }, payload: { enabled: true } });
    expect((await sso(A, { sub: 'sub-switch-new', preferred_username: 'switch-member' })).headers.location).toBe('/');
    await app.inject({ method: 'DELETE', url: `/api/sessions/${session.json().id}`, headers: { cookie: admin } });
  });

  it('REQ-TEN-003 privileged members cannot enable SSO (409); granting tenant_admin switches SSO off and revokes the SSO session', async () => {
    const admin = await adminOf(A);
    const rootId = (await member(tenant.A!, 'root')).id;
    const refused = await app.inject({ method: 'PUT', url: `/api/admin/members/${rootId}/sso`, headers: { cookie: admin }, payload: { enabled: true } });
    expect(refused.statusCode).toBe(409);
    const id = await ssoMember(A, 'promoted-member');
    const cookie = cookieOf(await sso(A, { sub: 'sub-promoted', preferred_username: 'promoted-member' }));
    expect((await me(cookie)).statusCode).toBe(200);
    const promoted = await app.inject({ method: 'PUT', url: `/api/admin/members/${id}/roles`, headers: { cookie: admin }, payload: { tenantRoles: ['tenant_admin'] } });
    expect([promoted.statusCode, promoted.json().ssoEnabled, promoted.json().tenantRoles]).toEqual([200, false, ['tenant_admin']]);
    // The SSO session does not carry administrator rights: it is gone.
    expect((await me(cookie)).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/admin/members', headers: { cookie } })).statusCode).toBe(401);
    expect((await auditRows(tenant.A!, 'member.sso-changed')).filter((r) => r.target === id).at(-1)).toMatchObject({ after: { ssoEnabled: false, bindingCleared: true, reason: 'privileged-role' } });
    expect((await sso(A, { sub: 'sub-promoted', preferred_username: 'promoted-member' })).headers.location).toBe(FAILED);
    // Members and auditors cannot switch SSO.
    const listed = (await app.inject({ method: 'GET', url: '/api/admin/members', headers: { cookie: admin } })).json() as { login: string; ssoEnabled: boolean }[];
    expect(listed.find((m) => m.login === 'sso-doctor')?.ssoEnabled).toBe(true);
    const doctor = cookieOf(await sso(A, { sub: 'sub-doctor', preferred_username: 'sso-doctor' }));
    expect((await app.inject({ method: 'PUT', url: `/api/admin/members/${id}/sso`, headers: { cookie: doctor }, payload: { enabled: true } })).statusCode).toBe(403);
    // Tenant B's admin cannot touch tenant A's member.
    expect((await app.inject({ method: 'PUT', url: `/api/admin/members/${id}/sso`, headers: { cookie: await adminOf(B) }, payload: { enabled: true } })).statusCode).toBe(404);
  });
});

const user = (name: string) => ({ sub: `sub-${name}`, preferred_username: name });
const settle = () => new Promise((r) => setTimeout(r, 300));

describe('REQ-TEN-003 单位账号登录与关闭 SSO、提权的并发（规格 016 AC6，安全审查 M1，真实数据库）', () => {
  for (const change of ['sso-off', 'promotion'] as const) {
    const apply = (admin: string, id: string) =>
      change === 'sso-off'
        ? app.inject({ method: 'PUT', url: `/api/admin/members/${id}/sso`, headers: { cookie: admin }, payload: { enabled: false } })
        : app.inject({ method: 'PUT', url: `/api/admin/members/${id}/roles`, headers: { cookie: admin }, payload: { tenantRoles: ['tenant_admin'] } });

    it(`REQ-TEN-003 ${change} committed after the login read the member: the login sees it at the locked re-read and is refused`, async () => {
      const name = `race-a-${change}`;
      const id = await ssoMember(A, name);
      expect((await sso(A, user(name))).headers.location).toBe('/'); // bound
      const admin = await adminOf(A);
      const g = arm('find');
      const loginP = sso(A, user(name));
      await g.reached;
      expect((await apply(admin, id)).statusCode).toBe(200); // commits while the login is paused
      g.release();
      const res = await loginP;
      expect(res.headers.location).toBe(FAILED);
      expect(await lastFailure(tenant.A!)).toMatchObject({ reason: change === 'sso-off' ? 'not-provisioned' : 'privileged', memberId: id });
    });

    it(`REQ-TEN-003 ${change} started after the login locked the member waits for it, then revokes the new session`, async () => {
      const name = `race-b-${change}`;
      const id = await ssoMember(A, name);
      expect((await sso(A, user(name))).headers.location).toBe('/');
      const admin = await adminOf(A);
      const g = arm('lock');
      const loginP = sso(A, user(name));
      await g.reached;
      const changeP = apply(admin, id); // blocks on the share lock held by the login transaction
      await settle();
      g.release();
      const [res, changed] = await Promise.all([loginP, changeP]);
      expect(changed.statusCode).toBe(200);
      expect(res.headers.location).toBe('/');
      // The session issued by the racing login was revoked by the change.
      expect((await me(cookieOf(res))).statusCode).toBe(401);
      expect((await auditRows(tenant.A!, 'member.sso-changed')).filter((r) => r.target === id).at(-1)).toMatchObject({ before: { ssoEnabled: true }, after: { ssoEnabled: false } });
    });
  }
});

