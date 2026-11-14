// End-to-end auth and tenancy against the compose PostgreSQL (fails when unavailable).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter } from '@guling/core';
import { localDbConfig } from '@guling/db/local';
import { buildApp } from '../src/app.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `iso-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
const B = { code: `iso-b-${suffix}`, admin: 'root', password: 'root-password-B1' };
let app: FastifyInstance;
let close: () => Promise<void>;

const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (tenantCode: string, l: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } });

beforeAll(async () => {
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  await bootstrap(config, { tenantCode: B.code, tenantName: 'B', admin: B.admin, password: B.password });
  const { db, deps } = composeServices({ appUrl: config.appUrl }, { hosts: {}, hostSecret: '', modelGatewayUrl: 'http://127.0.0.1:9/v1', modelIds: ['m'], workspaceRoot: '/tmp/guling-ws-test', ...busRuntime(testKeys(), { mcp: 1, dataPlaneInternal: 1, serverInternal: 1 }) });
  // All test logins come from one address; the production limiter (10/min burst) is covered by unit tests.
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  close = async () => {
    await app.close();
    await db.close();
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
