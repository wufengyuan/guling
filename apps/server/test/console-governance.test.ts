// Spec 056 package A: the governance routes (console-governance.yaml) — registered from the document, 401 before the
// handler, query and path checked by the schema, the principal from the session, and the response serialised with the
// document's schemas (keys outside them never leave). Authorisation itself is ConsoleGovernanceService's (core tests).
import { describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { ConsoleGovernanceService, type ApprovalMetaRow, type GovernanceDeps, type Principal } from '@guling/core';
import { buildApp } from '../src/app.ts';
import { operations } from '../src/openapi-routes.ts';
import { stubDeps } from './stubs.ts';

const SPACE = '00000000-0000-4000-8000-0000000000bb';
const OTHER = '00000000-0000-4000-8000-0000000000cc';
const TENANT = '00000000-0000-4000-8000-0000000000aa';
const MEMBER = '00000000-0000-4000-8000-000000000001';

function governance(): ConsoleGovernanceService {
  const deps: GovernanceDeps = {
    spaces: async () => [{ id: SPACE, name: '心内科（合成）', status: 'active' }, { id: OTHER, name: '其他科（合成）', status: 'active' }],
    spaceConfig: async () => ({}),
    approvals: {
      overview: async (_t, f) => ({
        rows: ([{ id: '00000000-0000-4000-8000-0000000000a1', kind: 'write', status: 'pending', spaceId: SPACE, spaceName: '心内科（合成）', memberId: MEMBER, memberName: '医生（合成）', createdAt: new Date(), expiresAt: new Date(), decidedAt: null, overdue: false }] satisfies ApprovalMetaRow[]).filter((r) => f.spaceIds === null || f.spaceIds.includes(r.spaceId)),
        counts: { pending: 1, answered: 0, approved: 0, rejected: 0, expired: 0, cancelled: 0 },
        overdue: 0,
      }),
    },
    kernels: () => ({ production: '1.0.0', versions: ['1.0.0'] }),
    capabilities: () => undefined,
    instances: async () => [],
    profile: async () => ({ models: ['local-qwen'], defaultModel: 'local-qwen' }),
    instruction: async () => undefined,
  };
  return new ConsoleGovernanceService(deps);
}

async function login(app: Awaited<ReturnType<typeof buildApp>>) {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } });
  return `guling_session=${r.cookies.find((c) => c.name === 'guling_session')!.value}`;
}

/** stubDeps with a principal holding the given roles. */
function withRoles(tenantRoles: string[], owns: string[] = []) {
  const base = stubDeps();
  const principal = async (): Promise<Principal> => ({ tenantId: TENANT, memberId: MEMBER, platformAdmin: false, tenantRoles, spaceRoles: new Map(owns.map((s) => [s, ['space_owner']])), memberships: new Set(owns) });
  return { ...base, tenancy: { ...base.tenancy, principal } as unknown as typeof base.tenancy, governance: governance() };
}

describe('规格 056 包 A 治理总览接口', () => {
  it('REQ-CH-009 按文档注册、未登录 401、参数在处理前校验、只读响应不缓存', async () => {
    const app = await buildApp(withRoles(['tenant_admin']), { cookieSecure: false, logLevel: 'silent' });
    for (const op of operations(loadOpenApi('console-governance'))) expect(app.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), op.path).toBe(true);
    for (const url of ['/api/admin/access-policy', `/api/admin/plugin-permissions?spaceId=${SPACE}`, '/api/admin/approvals', '/api/admin/runtime', `/api/admin/spaces/${SPACE}/kernel-profile`]) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
    }
    const cookie = await login(app);
    for (const url of ['/api/admin/access-policy', `/api/admin/plugin-permissions?spaceId=${SPACE}`, '/api/admin/approvals?status=pending', '/api/admin/runtime', `/api/admin/spaces/${SPACE}/kernel-profile`]) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(r.statusCode, url).toBe(200);
      expect(r.headers['cache-control']).toBe('no-store');
    }
    for (const url of ['/api/admin/plugin-permissions', '/api/admin/plugin-permissions?spaceId=x', '/api/admin/approvals?status=bogus', '/api/admin/approvals?spaceId=x', '/api/admin/spaces/x/kernel-profile']) {
      expect((await app.inject({ method: 'GET', url, headers: { cookie } })).statusCode, url).toBe(400);
    }
    const approvals = (await app.inject({ method: 'GET', url: '/api/admin/approvals', headers: { cookie } })).json();
    expect(Object.keys(approvals.items[0]).toSorted()).toEqual(['createdAt', 'decidedAt', 'expiresAt', 'id', 'kind', 'member', 'overdue', 'spaceId', 'spaceName', 'status']);
    expect((await app.inject({ method: 'GET', url: '/api/admin/spaces/00000000-0000-4000-8000-0000000000ff/kernel-profile', headers: { cookie } })).json()).toMatchObject({ code: 'space-not-found' });
    await app.close();
  });

  it('REQ-TEN-002 空间负责人只见自己的空间，越权 403，普通成员 403', async () => {
    const owner = await buildApp(withRoles([], [SPACE]), { cookieSecure: false, logLevel: 'silent' });
    let cookie = await login(owner);
    expect((await owner.inject({ method: 'GET', url: `/api/admin/plugin-permissions?spaceId=${SPACE}`, headers: { cookie } })).statusCode).toBe(200);
    expect((await owner.inject({ method: 'GET', url: `/api/admin/plugin-permissions?spaceId=${OTHER}`, headers: { cookie } })).statusCode).toBe(403);
    expect((await owner.inject({ method: 'GET', url: `/api/admin/approvals?spaceId=${OTHER}`, headers: { cookie } })).statusCode).toBe(403);
    expect((await owner.inject({ method: 'GET', url: `/api/admin/spaces/${OTHER}/kernel-profile`, headers: { cookie } })).statusCode).toBe(403);
    const rt = (await owner.inject({ method: 'GET', url: '/api/admin/runtime', headers: { cookie } })).json();
    expect(rt.spaces.map((s: { spaceId: string }) => s.spaceId)).toEqual([SPACE]);
    await owner.close();
    const member = await buildApp(withRoles([]), { cookieSecure: false, logLevel: 'silent' });
    cookie = await login(member);
    for (const url of ['/api/admin/access-policy', '/api/admin/approvals', '/api/admin/runtime', `/api/admin/plugin-permissions?spaceId=${SPACE}`]) {
      expect((await member.inject({ method: 'GET', url, headers: { cookie } })).statusCode, url).toBe(403);
    }
    await member.close();
    const auditor = await buildApp(withRoles(['auditor']), { cookieSecure: false, logLevel: 'silent' });
    cookie = await login(auditor);
    expect((await auditor.inject({ method: 'GET', url: '/api/admin/access-policy', headers: { cookie } })).statusCode).toBe(200);
    expect((await auditor.inject({ method: 'GET', url: '/api/admin/approvals', headers: { cookie } })).statusCode).toBe(403);
    await auditor.close();
  });

  it('REQ-DP-003 数据插件工具角色 PUT：未登录 401、请求体按文档校验、交给数据插件服务、未启用 503', async () => {
    const INSTALL = '00000000-0000-4000-8000-0000000000e2';
    const url = `/api/admin/data-plugins/${INSTALL}/tools/lab/query_results/roles`;
    const calls: unknown[] = [];
    const deps = { ...withRoles(['tenant_admin']), dataPlugins: { putToolRoles: async (_p: Principal, installId: string, server: string, tool: string, roles: string[] | null) => (calls.push([installId, server, tool, roles]), { installId, server, tool, roles, extra: 'never-leaves' }) } as never };
    const app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
    expect((await app.inject({ method: 'PUT', url, payload: { roles: ['doctor'] } })).statusCode).toBe(401);
    const cookie = await login(app);
    for (const payload of [{}, { roles: ['Doctor!'] }, { roles: Array.from({ length: 17 }, () => 'doctor') }, { roles: ['doctor'], more: 1 }]) {
      expect((await app.inject({ method: 'PUT', url, payload, headers: { cookie } })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await app.inject({ method: 'PUT', url: `/api/admin/data-plugins/${INSTALL}/tools/Bad Server/query_results/roles`, payload: { roles: null }, headers: { cookie } })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'PUT', url, payload: { roles: ['doctor'] }, headers: { cookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ installId: INSTALL, server: 'lab', tool: 'query_results', roles: ['doctor'] });
    expect((await app.inject({ method: 'PUT', url, payload: { roles: null }, headers: { cookie } })).json()).toMatchObject({ roles: null });
    expect(calls).toEqual([[INSTALL, 'lab', 'query_results', ['doctor']], [INSTALL, 'lab', 'query_results', null]]);
    await app.close();
    const bare = await buildApp(withRoles(['tenant_admin']), { cookieSecure: false, logLevel: 'silent' });
    const c2 = await login(bare);
    const r = await bare.inject({ method: 'PUT', url, payload: { roles: ['doctor'] }, headers: { cookie: c2 } });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ code: 'data-plugins-unavailable' });
    await bare.close();
  });

  it('没有治理服务时 503', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const cookie = await login(app);
    const r = await app.inject({ method: 'GET', url: '/api/admin/runtime', headers: { cookie } });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ code: 'governance-unavailable' });
    await app.close();
  });
});
