// End-to-end auth and tenancy against the compose PostgreSQL (fails when unavailable).
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter } from '@guling/core';
import { FakeKernelAdapter, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';
import { localTestLauncher } from './local-launcher.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `iso-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
const B = { code: `iso-b-${suffix}`, admin: 'root', password: 'root-password-B1' };
let app: FastifyInstance;
let sim: SimModelServer;
let tools: ContractToolServer;
let close: () => Promise<void>;

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (tenantCode: string, l: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } });

beforeAll(async () => {
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  await bootstrap(config, { tenantCode: B.code, tenantName: 'B', admin: B.admin, password: B.password });
  // The fake kernel lets the NFR-SEC-002 cases below open a real session in tenant A.
  sim = await startSimModel();
  tools = await startToolServer();
  const { db, deps } = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), ...busRuntime(testKeys(), { mcp: 1, dataPlaneInternal: 1, serverInternal: 1 }), toolBusUrl: tools.url, adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-fake-instances-'))),
  );
  // All test logins come from one address; the production limiter (10/min burst) is covered by unit tests.
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  close = async () => {
    await app.close();
    await deps.runtime.pool.shutdown();
    await db.close();
    await sim.close();
    await tools.close();
  };
});
afterAll(async () => close?.());

describe('REQ-TEN-003 登录与会话（真实数据库）', () => {
  it('logs in with tenant code, answers failures identically, and logs out', async () => {
    const ok = await login(A.code, A.admin, A.password);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().member).toMatchObject({ login: 'root', platformAdmin: true, tenantRoles: ['tenant_admin'] });
    const failures = await Promise.all([login(A.code, A.admin, 'wrong-password'), login(A.code, 'nobody', A.password), login(B.code, A.admin, A.password)]);
    for (const f of failures) expect([f.statusCode, f.json().message]).toEqual([401, '租户、账号或密码不正确']);
    const cookie = cookieOf(ok);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
  });
});

describe('REQ-TEN-001 / REQ-TEN-002 租户隔离与权限（真实数据库）', () => {
  it('a tenant admin manages only their tenant; members get 403 with a Chinese message; disabling revokes sessions', async () => {
    const adminA = cookieOf(await login(A.code, A.admin, A.password));
    const adminB = cookieOf(await login(B.code, B.admin, B.password));
    const space = await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: adminA }, payload: { name: '心内科' } });
    expect(space.statusCode).toBe(201);
    const doc = await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminA }, payload: { login: 'dr-li', displayName: '李医生', password: 'doctor-password-1' } });
    expect(doc.statusCode).toBe(201);
    const spaceId = space.json().id as string;
    const memberId = doc.json().id as string;
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${memberId}`, headers: { cookie: adminA }, payload: { roles: ['member', 'doctor'] } })).statusCode).toBe(200);

    // Tenant B cannot see or touch tenant A's objects.
    const bMembers = await app.inject({ method: 'GET', url: '/api/admin/members', headers: { cookie: adminB } });
    expect(bMembers.json().map((m: { login: string }) => m.login)).toEqual(['root']);
    expect((await app.inject({ method: 'PUT', url: `/api/admin/members/${memberId}/status`, headers: { cookie: adminB }, payload: { status: 'disabled' } })).statusCode).toBe(404);

    // The doctor sees their space, cannot administer, cannot enter other spaces.
    const docCookie = cookieOf(await login(A.code, 'dr-li', 'doctor-password-1'));
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: docCookie } });
    expect(me.json().spaces).toEqual([{ id: spaceId, name: '心内科', roles: ['member', 'doctor'] }]);
    expect((await app.inject({ method: 'PUT', url: '/api/me/space', headers: { cookie: docCookie }, payload: { spaceId } })).statusCode).toBe(204);
    const forbidden = await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: docCookie }, payload: { name: 'x' } });
    expect([forbidden.statusCode, forbidden.json().message]).toEqual([403, '没有权限执行该操作']);
    expect((await app.inject({ method: 'PUT', url: '/api/me/space', headers: { cookie: docCookie }, payload: { spaceId: randomUUID() } })).statusCode).toBe(403);

    // Tenant admins cannot make anyone platform admin.
    expect((await app.inject({ method: 'PUT', url: `/api/admin/members/${memberId}/roles`, headers: { cookie: adminA }, payload: { tenantRoles: ['platform_admin'] } })).statusCode).toBe(400);

    // Disabling the member kills the existing session immediately.
    expect((await app.inject({ method: 'PUT', url: `/api/admin/members/${memberId}/status`, headers: { cookie: adminA }, payload: { status: 'disabled' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: docCookie } })).statusCode).toBe(401);
    expect((await login(A.code, 'dr-li', 'doctor-password-1')).statusCode).toBe(401);
  });

  it('bootstrap is idempotent and does not reset an existing admin without --reset', async () => {
    const again = await bootstrap(localDbConfig(), { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: 'another-password-1' });
    expect(again.created).toBe(false);
    expect((await login(A.code, A.admin, A.password)).statusCode).toBe(200);
    expect((await login(A.code, A.admin, 'another-password-1')).statusCode).toBe(401);
  });

  it('only platform admins create tenants; duplicate codes conflict', async () => {
    const adminA = cookieOf(await login(A.code, A.admin, A.password));
    const code = `iso-c-${suffix}`;
    expect((await app.inject({ method: 'POST', url: '/api/admin/tenants', headers: { cookie: adminA }, payload: { code, name: 'C' } })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/admin/tenants', headers: { cookie: adminA }, payload: { code, name: 'C' } })).statusCode).toBe(409);
  });
});

const me = (cookie: string) => app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });

describe('NFR-SEC-002 会话 Cookie 凭据矩阵（规格 015 AC2）', () => {
  it('NFR-SEC-002 a forged, well-formed session cookie is refused with 401', async () => {
    // Same shape as an issued token (gws_ + 43 base64url characters), but never issued.
    const forged = `gws_${randomBytes(32).toString('base64url')}`;
    expect(forged).toMatch(/^gws_[A-Za-z0-9_-]{43}$/);
    const cookie = `guling_session=${forged}`;
    for (const res of [
      await me(cookie),
      await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie } }),
      await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie } }),
      await app.inject({ method: 'GET', url: '/api/admin/spaces', headers: { cookie } }),
      await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie }, payload: { name: '伪造' } }),
    ]) {
      expect(res.statusCode).toBe(401);
    }
    // A genuine cookie with one character changed is just another forgery.
    const genuine = cookieOf(await login(A.code, A.admin, A.password));
    const last = genuine.at(-1)!;
    expect((await me(`${genuine.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`)).statusCode).toBe(401);
    expect((await me(genuine)).statusCode).toBe(200);
  });

  it('NFR-SEC-002 a cookie used after logout is refused with 401 everywhere, while other cookies stay valid', async () => {
    const first = cookieOf(await login(A.code, A.admin, A.password));
    const second = cookieOf(await login(A.code, A.admin, A.password));
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: first } })).statusCode).toBe(204);
    for (const res of [
      await me(first),
      await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie: first } }),
      await app.inject({ method: 'GET', url: '/api/admin/members', headers: { cookie: first } }),
      await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: first }, payload: { name: '登出后' } }),
      await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: first } }),
    ]) {
      expect(res.statusCode).toBe(401);
    }
    // Logging out ends only that cookie.
    expect((await me(second)).statusCode).toBe(200);
  });

  it("NFR-SEC-002 tenant B's cookies reach tenant A's session (404) and space (404) as if they did not exist", async () => {
    const adminA = cookieOf(await login(A.code, A.admin, A.password));
    const adminB = cookieOf(await login(B.code, B.admin, B.password));
    const spaceA = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: adminA }, payload: { name: `跨租户-${suffix}` } })).json().id as string;
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceA}/kernel`, headers: { cookie: adminA }, payload: { kernelVersion: '1.0.0' } })).statusCode).toBe(200);
    const docA = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminA }, payload: { login: 'dr-cross-a', displayName: '甲医生', password: 'doctor-password-1' } })).json().id as string;
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceA}/members/${docA}`, headers: { cookie: adminA }, payload: { roles: ['member'] } });
    const docACookie = cookieOf(await login(A.code, 'dr-cross-a', 'doctor-password-1'));
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: docACookie }, payload: { spaceId: spaceA, purpose: 'clinical' } });
    expect(created.statusCode, created.body).toBe(201);
    const sessionA = created.json().id as string;
    // Tenant B: a plain member (also member of a B space) and the B admin.
    const spaceB = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: adminB }, payload: { name: `乙空间-${suffix}` } })).json().id as string;
    const docB = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminB }, payload: { login: 'dr-cross-b', displayName: '乙医生', password: 'doctor-password-1' } })).json().id as string;
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceB}/members/${docB}`, headers: { cookie: adminB }, payload: { roles: ['member'] } });
    const docBCookie = cookieOf(await login(B.code, 'dr-cross-b', 'doctor-password-1'));

    // Session: every operation is 404 for both B cookies.
    for (const cookie of [docBCookie, adminB]) {
      expect((await app.inject({ method: 'GET', url: `/api/sessions/${sessionA}`, headers: { cookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/sessions/${sessionA}/events`, headers: { cookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: `/api/sessions/${sessionA}/events?after=1`, headers: { cookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/sessions/${sessionA}/messages`, headers: { cookie }, payload: { text: '跨租户' } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/api/sessions/${sessionA}/cancel`, headers: { cookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${sessionA}`, headers: { cookie } })).statusCode).toBe(404);
      const listed = (await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie } })).json() as { id: string }[];
      expect(listed.some((s) => s.id === sessionA)).toBe(false);
    }
    // The session is untouched.
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${sessionA}`, headers: { cookie: docACookie } })).json().status).toBe('active');

    // Space: the B admin passes role checks, so only tenant scoping stands between it and tenant A's space.
    const v = (await app.inject({ method: 'GET', url: `/api/admin/spaces/${spaceA}/config`, headers: { cookie: adminA } })).json();
    expect((await app.inject({ method: 'GET', url: `/api/admin/spaces/${spaceA}/config`, headers: { cookie: adminB } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceA}/config`, headers: { cookie: adminB }, payload: { revision: v.revision, config: { presets: [], modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical' } } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceA}/status`, headers: { cookie: adminB }, payload: { status: 'disabled' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceA}/kernel`, headers: { cookie: adminB }, payload: { kernelVersion: '1.0.0' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceA}/members/${docB}`, headers: { cookie: adminB }, payload: { roles: ['member'] } })).statusCode).toBe(404);
    const spacesB = (await app.inject({ method: 'GET', url: '/api/admin/spaces', headers: { cookie: adminB } })).json() as { id: string }[];
    expect(spacesB.some((s) => s.id === spaceA)).toBe(false);
    // The plain B member cannot tell tenant A's space from a space that does not exist.
    const nowhere = randomUUID();
    for (const [method, url, payload] of [
      ['PUT', '/api/me/space', (id: string) => ({ spaceId: id })],
      ['POST', '/api/sessions', (id: string) => ({ spaceId: id, purpose: 'clinical' })],
    ] as const) {
      const foreign = await app.inject({ method, url, headers: { cookie: docBCookie }, payload: payload(spaceA) });
      const missing = await app.inject({ method, url, headers: { cookie: docBCookie }, payload: payload(nowhere) });
      expect([foreign.statusCode, foreign.json().message]).toEqual([missing.statusCode, missing.json().message]);
    }
    // Tenant A's space is unchanged.
    const after = (await app.inject({ method: 'GET', url: `/api/admin/spaces/${spaceA}/config`, headers: { cookie: adminA } })).json();
    expect(after).toEqual(v);
    expect((await app.inject({ method: 'GET', url: '/api/admin/spaces', headers: { cookie: adminA } })).json().find((s: { id: string }) => s.id === spaceA)).toMatchObject({ status: 'active', kernelVersion: '1.0.0' });
    await app.inject({ method: 'DELETE', url: `/api/sessions/${sessionA}`, headers: { cookie: docACookie } });
  });

  it("NFR-SEC-002 tenant B's admin cookie reads no member list of tenant A's space (404)", async () => {
    const adminA = cookieOf(await login(A.code, A.admin, A.password));
    const adminB = cookieOf(await login(B.code, B.admin, B.password));
    const spaceA = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: adminA }, payload: { name: `成员列表-${suffix}` } })).json().id as string;
    const docA = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminA }, payload: { login: 'dr-list-a', displayName: '丙医生', password: 'doctor-password-1' } })).json().id as string;
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceA}/members/${docA}`, headers: { cookie: adminA }, payload: { roles: ['member'] } })).statusCode).toBe(200);
    const res = await app.inject({ method: 'GET', url: `/api/admin/spaces/${spaceA}/members`, headers: { cookie: adminB } });
    // Like config, status, kernel and member roles of a foreign space: not found (spec 015 AC2), never an (empty) list.
    expect(res.statusCode, res.body).toBe(404);
  });
});
