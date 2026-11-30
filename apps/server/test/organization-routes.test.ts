// Spec 057 P0: the organization routes (organization.yaml) and GET /api/me's new fields. Built with fastify +
// registerOpenApi on the documented paths; the services are stubs that record what the transport hands them (the
// principal always from the session, never from the body). Response schemas serialise the new fields (a dropped field
// would silently hide the hierarchy). Synthetic values only.
import Fastify, { type FastifyRequest } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type Member, type Principal, type Space } from '@guling/core';
import type { ServerDeps } from '../src/context.ts';
import { authHandlers } from '../src/handlers/auth.ts';
import { organizationHandlers } from '../src/handlers/organization.ts';
import { registerOpenApi } from '../src/openapi-routes.ts';

const T = '00000000-0000-4000-8000-0000000000aa';
const ME = '00000000-0000-4000-8000-0000000000dd';
const UNIT = '00000000-0000-4000-8000-000000000001';
const PARENT = '00000000-0000-4000-8000-000000000002';
const member: Member = { id: ME, tenantId: T, login: 'doc', displayName: '演示医生', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false, orgUnitId: UNIT, title: '主治医师' };
const principal = { tenantId: T, memberId: ME, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[PARENT, ['member']]]), memberships: new Set([PARENT]), member } as Principal & { member: Member };
const team: Space = { id: '00000000-0000-4000-8000-000000000003', tenantId: T, name: '心衰随访小组', status: 'active', configRevision: 1, kind: 'team', parentId: PARENT, orgUnitId: null, createdBy: ME };

async function authenticate(request: FastifyRequest): Promise<void> {
  if (request.headers.cookie !== 'guling_session=ok') throw new DomainError('unauthenticated', '请先登录');
  request.ctx = { session: { currentSpaceId: null } as never, principal };
}

const calls: unknown[][] = [];
const org = {
  listUnits: async () => [{ id: UNIT, tenantId: T, parentId: null, kind: 'department', name: '心内科', code: null, sortOrder: 0 }],
  createTeamSpace: async (p: Principal, input: unknown) => (calls.push(['createTeamSpace', p.memberId, input]), team),
  setTeamSpacesSetting: async (_p: Principal, allowed: boolean) => {
    if (allowed) throw new DomainError('forbidden', '没有权限执行该操作');
    return allowed;
  },
  meExtras: async () => ({ orgUnit: { id: UNIT, name: '心内科' }, teamSpacesAllowed: true }),
};
const deps = {
  tenancy: { org, mySpaces: async () => [{ ...team, roles: ['space_owner', 'member'] }] },
  access: { spaceConfig: async () => ({}) },
} as unknown as ServerDeps;

const app = Fastify();
app.setErrorHandler((error: Error & { statusCode?: number; status?: number; publicCode?: string }, request, reply) =>
  reply.status(error instanceof DomainError ? error.status : (error.statusCode ?? 500)).send({ code: error instanceof DomainError ? error.publicCode : 'internal', message: String(error.message).slice(0, 200), traceId: request.id }),
);
registerOpenApi(app, loadOpenApi('organization'), organizationHandlers(deps), authenticate);
const internal = loadOpenApi('internal');
registerOpenApi(app, { ...internal, paths: { '/api/me': internal.paths['/api/me']! } } as typeof internal, { getMe: authHandlers(deps, { cookieSecure: false }).getMe! }, authenticate);
afterAll(async () => app.close());
const cookie = { cookie: 'guling_session=ok' };

describe('REQ-TEN-001 组织架构与团队空间接口（规格 057）', () => {
  it('REQ-TEN-001 成员新建团队空间：主体来自会话，返回带类型、上级与创建者', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/spaces', headers: cookie, payload: { name: '心衰随访小组', parentId: PARENT } });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toEqual({ id: team.id, name: '心衰随访小组', status: 'active', configRevision: 1, kind: 'team', parentId: PARENT, orgUnitId: null, createdBy: ME });
    expect(calls.at(-1)).toEqual(['createTeamSpace', ME, { name: '心衰随访小组', parentId: PARENT }]);
  });

  it('REQ-TEN-001 请求体夹带的类型或创建者不会传给服务（多余字段被丢弃，团队类型与创建者由服务决定）', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/spaces', headers: cookie, payload: { name: 'x', kind: 'department', createdBy: PARENT } });
    expect(r.statusCode, r.body).toBe(201);
    expect(calls.at(-1)).toEqual(['createTeamSpace', ME, { name: 'x', parentId: null }]);
  });

  it('REQ-TEN-002 未登录 401；服务拒绝原样返回 403', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/org-units' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/tenant/team-spaces', headers: cookie, payload: { allowed: true } })).statusCode).toBe(403);
  });

  it('REQ-TEN-001 组织单元列表不含租户 id', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/admin/org-units', headers: cookie });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual([{ id: UNIT, parentId: null, kind: 'department', name: '心内科', code: null, sortOrder: 0 }]);
  });

  it('REQ-TEN-003 GET /api/me 带本人组织单元、职称、团队空间开关与空间类型', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/me', headers: cookie });
    expect(r.statusCode, r.body).toBe(200);
    const me = r.json();
    expect(me.member).toMatchObject({ orgUnitId: UNIT, title: '主治医师' });
    expect(me.orgUnit).toEqual({ id: UNIT, name: '心内科' });
    expect(me.teamSpacesAllowed).toBe(true);
    expect(me.spaces[0]).toMatchObject({ id: team.id, kind: 'team', parentId: PARENT, defaultScope: 'own' });
  });
});
