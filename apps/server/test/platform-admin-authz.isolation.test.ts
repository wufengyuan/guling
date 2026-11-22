// Spec 048 T005 (AC3, AC8; design 8): a platform admin without tenant roles is refused every tenant governance interface
// of their own tenant and of any other tenant, without side effects and without revealing existence; the tenant admin
// (control) succeeds with the same requests; a platform admin demoted by the tenant is refused at the next request. The
// route set is derived from `x-authz` in internal.yaml (security re-review F3). Synthetic data only; no credentials or
// session cookies are printed.
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { KERNEL, marketStack, type MarketStack } from './market-stack.ts';
import { seedGrant, tenantCodeOf } from './grant-fixture.ts';

/** The tenant governance actions tightened by spec 048 ("影响面" table). */
const TIGHTENED = [
  'member.list', 'member.create', 'member.status', 'member.sso', 'member.tenant-roles',
  'space.list-all', 'space.create', 'space.status', 'space.update', 'space.members.read', 'space.members.manage',
  'tenant.retention.read', 'tenant.retention.write', 'model.list', 'model.manage', 'space.config.read',
  'instance.list', 'instance.restart', 'space.kernel', 'instructions.tenant.write', 'instructions.space.write', 'space-grant.revoke-any',
];

/** Ids of one tenant's synthetic resources a row's request is built from. */
interface Ctx {
  tenantId: string;
  spaceId: string;
  memberId: string;
  instanceId: string;
  grantId: string;
  model: string;
  config: { revision: number; config: Record<string, unknown> };
  settings: Record<string, unknown>;
}
type Expect = 403 | 404 | 'empty';
interface Row {
  op: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: (c: Ctx) => string;
  body?: (c: Ctx) => unknown;
  /** What `u0` (platform admin, no tenant role) gets in their own tenant. */
  expect: Expect;
  /** The tenant admin's (control) request when it differs from u0's (fresh synthetic objects for destructive calls). */
  control?: (c: Ctx & Victims) => { path: string; body?: unknown };
}
interface Victims {
  statusVictim: string;
  ssoVictim: string;
  rolesVictim: string;
  spaceVictim: string;
  memberVictim: string;
  deleteModel: string;
  restartInstance: string;
  stopInstance: string;
  resetInstance: string;
}

const ROUTES: readonly Row[] = [
  { op: 'listMembers', method: 'GET', path: () => '/api/admin/members', expect: 403 },
  { op: 'createMember', method: 'POST', path: () => '/api/admin/members', body: () => ({ login: `pa-new-${randomUUID().slice(0, 6)}`, displayName: '新成员（合成）', password: 'market-password-1' }), expect: 403 },
  { op: 'setMemberStatus', method: 'PUT', path: (c) => `/api/admin/members/${c.memberId}/status`, body: () => ({ status: 'disabled' }), expect: 403, control: (c) => ({ path: `/api/admin/members/${c.statusVictim}/status`, body: { status: 'disabled' } }) },
  { op: 'setMemberSso', method: 'PUT', path: (c) => `/api/admin/members/${c.memberId}/sso`, body: () => ({ enabled: true }), expect: 403, control: (c) => ({ path: `/api/admin/members/${c.ssoVictim}/sso`, body: { enabled: true } }) },
  { op: 'setMemberTenantRoles', method: 'PUT', path: (c) => `/api/admin/members/${c.memberId}/roles`, body: () => ({ tenantRoles: ['auditor'] }), expect: 403, control: (c) => ({ path: `/api/admin/members/${c.rolesVictim}/roles`, body: { tenantRoles: ['auditor'] } }) },
  { op: 'listSpaces', method: 'GET', path: () => '/api/admin/spaces', expect: 403 },
  { op: 'createSpace', method: 'POST', path: () => '/api/admin/spaces', body: () => ({ name: `新空间（合成）-${randomUUID().slice(0, 6)}` }), expect: 403 },
  { op: 'setSpaceStatus', method: 'PUT', path: (c) => `/api/admin/spaces/${c.spaceId}/status`, body: () => ({ status: 'disabled' }), expect: 403, control: (c) => ({ path: `/api/admin/spaces/${c.spaceVictim}/status`, body: { status: 'disabled' } }) },
  { op: 'putSpaceConfig', method: 'PUT', path: (c) => `/api/admin/spaces/${c.spaceId}/config`, body: (c) => c.config, expect: 403 },
  { op: 'listSpaceMembers', method: 'GET', path: (c) => `/api/admin/spaces/${c.spaceId}/members`, expect: 403 },
  { op: 'putSpaceMember', method: 'PUT', path: (c) => `/api/admin/spaces/${c.spaceId}/members/${c.memberId}`, body: () => ({ roles: ['member'] }), expect: 403, control: (c) => ({ path: `/api/admin/spaces/${c.spaceId}/members/${c.memberVictim}`, body: { roles: ['member'] } }) },
  { op: 'getTenantRetention', method: 'GET', path: () => '/api/admin/tenant/retention', expect: 403 },
  { op: 'setTenantRetention', method: 'PUT', path: () => '/api/admin/tenant/retention', body: () => ({ sessionRetentionDays: null }), expect: 403 },
  { op: 'listModels', method: 'GET', path: () => '/api/admin/models', expect: 403 },
  { op: 'listModelBackends', method: 'GET', path: () => '/api/admin/model-backends', expect: 403 }, // spec 022 AC1 (model.list)
  { op: 'getTenantEgress', method: 'GET', path: () => '/api/admin/tenant/egress', expect: 403 },
  { op: 'putModel', method: 'PUT', path: (c) => `/api/admin/models/${c.model}`, body: () => ({ backend: 'sim', backendModel: 'sim-orchestrator', egress: false }), expect: 403 },
  { op: 'deleteModel', method: 'DELETE', path: (c) => `/api/admin/models/${c.model}`, expect: 403, control: (c) => ({ path: `/api/admin/models/${c.deleteModel}` }) },
  { op: 'setTenantEgress', method: 'PUT', path: () => '/api/admin/tenant/egress', body: () => ({ allowed: false }), expect: 403 },
  { op: 'getSpaceConfig', method: 'GET', path: (c) => `/api/admin/spaces/${c.spaceId}/config`, expect: 403 },
  { op: 'listInstances', method: 'GET', path: () => '/api/admin/instances', expect: 403 },
  { op: 'listKernels', method: 'GET', path: () => '/api/admin/kernels', expect: 403 },
  { op: 'restartInstance', method: 'POST', path: (c) => `/api/admin/instances/${c.instanceId}/restart`, expect: 403, control: (c) => ({ path: `/api/admin/instances/${c.restartInstance}/restart` }) },
  { op: 'stopInstance', method: 'POST', path: (c) => `/api/admin/instances/${c.instanceId}/stop`, expect: 403, control: (c) => ({ path: `/api/admin/instances/${c.stopInstance}/stop` }) },
  { op: 'resetInstanceWorkspace', method: 'POST', path: (c) => `/api/admin/instances/${c.instanceId}/workspace/reset`, body: () => ({ confirm: true }), expect: 403, control: (c) => ({ path: `/api/admin/instances/${c.resetInstance}/workspace/reset`, body: { confirm: true } }) },
  { op: 'getTenantPersonalSettings', method: 'GET', path: () => '/api/admin/tenant/personal-instances', expect: 403 },
  { op: 'setTenantPersonalSettings', method: 'PUT', path: () => '/api/admin/tenant/personal-instances', body: (c) => c.settings, expect: 403 },
  { op: 'setSpaceKernel', method: 'PUT', path: (c) => `/api/admin/spaces/${c.spaceId}/kernel`, body: () => ({ kernelVersion: KERNEL }), expect: 403 },
  { op: 'putInstructions', method: 'PUT', path: (c) => `/api/instructions/tenant/${c.tenantId}`, body: () => ({ content: '租户约定（合成，规格 048）' }), expect: 403 },
  { op: 'putInstructions', method: 'PUT', path: (c) => `/api/instructions/space/${c.spaceId}`, body: () => ({ content: '空间约定（合成，规格 048）' }), expect: 403 },
  { op: 'getInstructions', method: 'GET', path: (c) => `/api/instructions/space/${c.spaceId}`, expect: 403 },
  // Spec 017 AC10: anyone who may not revoke gets 404 (existence is not revealed) — unchanged by spec 048.
  { op: 'revokeSpaceGrant', method: 'POST', path: (c) => `/api/space-grants/${c.grantId}/revoke`, expect: 404 },
  { op: 'listSpaceGrants', method: 'GET', path: () => '/api/space-grants?view=managed', expect: 'empty' },
];

let s: MarketStack;
let U: Ctx;
let T: Ctx;
let victims: Victims;
let uCode: string;

const json = (r: { body: string }) => {
  try {
    return JSON.parse(r.body) as Record<string, unknown>;
  } catch {
    return {};
  }
};
const call = (row: Row, c: Ctx, cookie: string) => s.req(row.method, row.path(c), cookie, row.body?.(c));
const loginAs = async (code: string, login: string) => {
  const res = await s.app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: code, login, password: 'market-password-1' } });
  return `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
};

/** A tenant admin's view of everything the batch could have changed (ids and states only; volatile metrics dropped). */
async function stateOf(admin: string, c: Ctx): Promise<unknown> {
  const get = async (u: string) => {
    const r = await s.req('GET', u, admin);
    return [r.statusCode, json(r)] as const;
  };
  const instances = (await s.req('GET', '/api/admin/instances', admin)).json() as { instances: { id: string; status: string; kernelVersion: string }[]; personalQuota: unknown };
  return {
    members: await get('/api/admin/members'),
    spaces: await get('/api/admin/spaces'),
    spaceMembers: await get(`/api/admin/spaces/${c.spaceId}/members`),
    config: ((await s.req('GET', `/api/admin/spaces/${c.spaceId}/config`, admin)).json() as { revision: number; config: unknown; kernelVersion: unknown }),
    models: await get('/api/admin/models'),
    egress: await get('/api/admin/tenant/egress'),
    retention: await get('/api/admin/tenant/retention'),
    settings: await get('/api/admin/tenant/personal-instances'),
    tenantInstructions: await get(`/api/instructions/tenant/${c.tenantId}`),
    spaceInstructions: await get(`/api/instructions/space/${c.spaceId}`),
    instances: instances.instances.map((i) => ({ id: i.id, status: i.status, kernelVersion: i.kernelVersion })).toSorted((a, b) => a.id.localeCompare(b.id)),
    grants: ((await s.req('GET', '/api/space-grants?view=managed', admin)).json() as { id: string; status: string }[]).map((g) => ({ id: g.id, status: g.status })),
  };
}

/** Audit event count and highest sequence number per tenant (owner connection; covers `actor: 'system'` companions). */
async function auditMarks(): Promise<Record<string, { n: number; max: string | null }>> {
  const rows = (await s.owner.withOwner((tx) => tx.query<{ tenant_id: string; n: number; max: string | null }>('select tenant_id, count(*)::int as n, max(seq)::text as max from audit_events where tenant_id = any($1::uuid[]) group by tenant_id', [[s.tenantId, s.tenantU]]))).rows;
  return Object.fromEntries(rows.map((r) => [r.tenant_id, { n: r.n, max: r.max }]));
}

/** One tenant's synthetic resources: a space with an owner, a member, a model, instructions, a grant and three instances. */
async function seedTenant(admin: string, code: string, tenantId: string, spaceId: string | undefined, label: string): Promise<{ ctx: Ctx; extra: Partial<Victims> }> {
  const mk = async (name: string, tenantRoles: string[] = []) => {
    const login = `pa-${label}-${name}-${randomUUID().slice(0, 4)}`;
    const r = await s.req('POST', '/api/admin/members', admin, { login, displayName: `${name}（合成）`, password: 'market-password-1', tenantRoles });
    if (r.statusCode !== 201) throw new Error(`member ${name}: ${r.statusCode}`);
    return { id: r.json().id as string, login };
  };
  let space = spaceId;
  if (space === undefined) {
    space = (await s.req('POST', '/api/admin/spaces', admin, { name: `${label} 空间（合成）` })).json().id as string;
    await s.req('PUT', `/api/admin/spaces/${space}/kernel`, admin, { kernelVersion: KERNEL });
  }
  const owner = await mk('owner');
  await s.req('PUT', `/api/admin/spaces/${space}/members/${owner.id}`, admin, { roles: ['space_owner', 'member'] });
  const ownerCookie = await loginAs(code, owner.login);
  const doc = await mk('doc');
  await s.req('PUT', `/api/admin/spaces/${space}/members/${doc.id}`, admin, { roles: ['member', 'doctor'] });
  const docCookie = await loginAs(code, doc.login);
  const model = `pa-${label}-model`;
  await s.req('PUT', `/api/admin/models/${model}`, admin, { backend: 'sim', backendModel: 'sim-orchestrator', egress: false });
  await s.req('PUT', `/api/instructions/tenant/${tenantId}`, admin, { content: `${label} 租户约定（合成）` });
  await s.req('PUT', `/api/instructions/space/${space}`, admin, { content: `${label} 空间约定（合成）` });
  const grant = await seedGrant(s, { adminCookie: admin, tenantCode: code, spaceId: space, approveAs: ownerCookie });
  // Three personal instances of one member (one per purpose).
  for (const purpose of ['clinical', 'qc_audit', 'research']) {
    const r = await s.req('POST', '/api/sessions', docCookie, { spaceId: space, purpose });
    if (r.statusCode !== 201) throw new Error(`session ${purpose}: ${r.statusCode}`);
    await s.req('DELETE', `/api/sessions/${r.json().id}`, docCookie);
  }
  const listed = (await s.req('GET', '/api/admin/instances', admin)).json() as { instances: { id: string; memberId: string | null; purpose: string | null }[] };
  const inst = (p: string) => listed.instances.find((i) => i.memberId === doc.id && i.purpose === p)!.id;
  const config = (await s.req('GET', `/api/admin/spaces/${space}/config`, admin)).json() as { revision: number; config: Record<string, unknown> };
  const { authoringInstancesMax: _a, ...settings } = (await s.req('GET', '/api/admin/tenant/personal-instances', admin)).json() as Record<string, unknown>;
  return {
    ctx: { tenantId, spaceId: space, memberId: doc.id, instanceId: inst('clinical'), grantId: grant.grantId, model, config: { revision: config.revision, config: config.config }, settings },
    extra: { restartInstance: inst('clinical'), stopInstance: inst('qc_audit'), resetInstance: inst('research') },
  };
}

/** Rows acting on U's personal instances (the control runs them first, see below). */
const instanceRow = (r: (typeof ROUTES)[number]) => ['restartInstance', 'stopInstance', 'resetInstanceWorkspace'].includes(r.op);

beforeAll(async () => {
  // Personal instances in both tenants U and T at once: one personal host per tenant (hosts are pinned per tenant).
  s = await marketStack('pa48', { personalHosts: 2 });
  uCode = await tenantCodeOf(s, s.tenantU);
  const tCode = await tenantCodeOf(s, s.tenantId);
  const u = await seedTenant(s.cookies.ua1!, uCode, s.tenantU, undefined, 'u');
  U = u.ctx;
  T = (await seedTenant(s.cookies.p1!, tCode, s.tenantId, s.spaceId, 't')).ctx;
  // The control's own objects for destructive calls (tenant U).
  const mk = async (name: string) => (await s.req('POST', '/api/admin/members', s.cookies.ua1!, { login: `pa-v-${name}-${randomUUID().slice(0, 4)}`, displayName: `${name}（合成）`, password: 'market-password-1' })).json().id as string;
  const spaceVictim = (await s.req('POST', '/api/admin/spaces', s.cookies.ua1!, { name: '待停用空间（合成）' })).json().id as string;
  const deleteModel = 'pa-u-delete-me';
  await s.req('PUT', `/api/admin/models/${deleteModel}`, s.cookies.ua1!, { backend: 'sim', backendModel: 'sim-orchestrator', egress: false });
  victims = { statusVictim: await mk('status'), ssoVictim: await mk('sso'), rolesVictim: await mk('roles'), spaceVictim, memberVictim: await mk('member'), deleteModel, ...(u.extra as Pick<Victims, 'restartInstance' | 'stopInstance' | 'resetInstance'>) };
}, 300_000);
afterAll(async () => s?.close());

describe('REQ-TEN-002 平台管理员不隐含租户管理员（规格 048 AC3）', () => {
  it('REQ-TEN-002 接口集合由 OpenAPI 文档的 x-authz 推导且相关前缀下的操作都带 x-authz', () => {
    // Every OpenAPI document (security review L3): the tenant governance routes are derived from all of them.
    const names = readdirSync(join(import.meta.dirname, '..', '..', '..', 'docs', '04-api', 'openapi')).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -'.yaml'.length));
    const derived = new Set<string>();
    const unmarked: string[] = [];
    for (const name of names) {
      const doc = loadOpenApi(name) as unknown as { paths?: Record<string, Record<string, { operationId?: string; 'x-authz'?: string[] }>> };
      for (const [path, item] of Object.entries(doc.paths ?? {})) {
        for (const op of Object.values(item)) {
          if (op?.operationId === undefined) continue;
          if (/^\/api\/(admin|platform)\/|^\/api\/space-grants|^\/api\/instructions\//.test(path) && !Array.isArray(op['x-authz'])) unmarked.push(`${name}:${op.operationId}`);
          if ((op['x-authz'] ?? []).some((a) => TIGHTENED.includes(a))) derived.add(op.operationId);
        }
      }
    }
    expect(names).toEqual(expect.arrayContaining(['internal', 'admin-console', 'data-gateway']));
    expect(unmarked).toEqual([]);
    expect([...derived].toSorted()).toEqual([...new Set(ROUTES.map((r) => r.op))].toSorted());
    expect(ROUTES).toHaveLength(33); // 32 rows of spec 048 + listModelBackends (spec 022 AC1)
  });

  it('REQ-TEN-002 平台管理员（无租户角色）对所属租户的每个租户治理接口一律 403 且无副作用', async () => {
    const beforeU = await stateOf(s.cookies.ua1!, U);
    const beforeT = await stateOf(s.cookies.p1!, T);
    const marks = await auditMarks();
    const got: string[] = [];
    for (const row of ROUTES) {
      const r = await call(row, U, s.cookies.u0!);
      if (row.expect === 'empty') got.push(`${row.op} ${r.statusCode} ${r.body}`);
      else got.push(`${row.op} ${r.statusCode}`);
    }
    expect(got).toEqual(ROUTES.map((row) => (row.expect === 'empty' ? `${row.op} 200 []` : `${row.op} ${row.expect}`)));
    expect(await auditMarks()).toEqual(marks);
    expect(await stateOf(s.cookies.ua1!, U)).toEqual(beforeU);
    expect(await stateOf(s.cookies.p1!, T)).toEqual(beforeT);
  }, 120_000);

  it('REQ-TEN-002 平台管理员对他租户资源同样被拒且不暴露存在性', async () => {
    const random: Ctx = { ...U, tenantId: randomUUID(), spaceId: randomUUID(), memberId: randomUUID(), instanceId: randomUUID(), grantId: randomUUID(), model: `pa-none-${randomUUID().slice(0, 6)}` };
    const marks = await auditMarks();
    const beforeT = await stateOf(s.cookies.p1!, T);
    const diffs: string[] = [];
    for (const row of ROUTES) {
      const real = await call(row, T, s.cookies.u0!);
      const fake = await call(row, random, s.cookies.u0!);
      const a = `${real.statusCode} ${String(json(real).code ?? '')}`;
      const b = `${fake.statusCode} ${String(json(fake).code ?? '')}`;
      if (a !== b) diffs.push(`${row.op} ${row.path(T)}: ${a} ≠ ${b}`);
      if (row.expect === 'empty') expect(real.body, row.op).toBe('[]');
      else expect([403, 404], `${row.op} ${row.path(T)}`).toContain(real.statusCode);
    }
    expect(diffs).toEqual([]);
    expect(await auditMarks()).toEqual(marks);
    expect(await stateOf(s.cookies.p1!, T)).toEqual(beforeT);
  }, 120_000);

  it('REQ-TEN-002 租户管理员（对照）可执行同样的操作', async () => {
    const failed: string[] = [];
    // The instance rows first: the control's putSpaceConfig (a new revision of U's space configuration) stops U's
    // personal instances, after which restart / stop / workspace reset of them answer 404.
    for (const row of [...ROUTES.filter(instanceRow), ...ROUTES.filter((r) => !instanceRow(r))]) {
      const c = { ...U, ...victims };
      const ctl = row.control?.(c);
      const r = await s.req(row.method, ctl?.path ?? row.path(U), s.cookies.ua1!, ctl === undefined ? row.body?.(U) : ctl.body);
      if (r.statusCode >= 300) failed.push(`${row.op} ${r.statusCode} ${String(json(r).code ?? '')}`);
      if (row.op === 'putSpaceConfig' && r.statusCode === 200) U.config = { revision: (r.json() as { revision: number }).revision, config: U.config.config };
      if (row.expect === 'empty') expect((r.json() as unknown[]).length, 'managed view of the tenant admin').toBeGreaterThan(0);
    }
    expect(failed).toEqual([]);
  }, 120_000);

  it('REQ-TEN-002 被收回租户管理员角色的平台管理员下一次请求即被拒', async () => {
    const login = `pa-u2-${randomUUID().slice(0, 6)}`;
    const u2 = (await s.req('POST', '/api/admin/members', s.cookies.ua1!, { login, displayName: '平台兼租户管理员（合成）', password: 'market-password-1', tenantRoles: ['tenant_admin'] })).json().id as string;
    // The platform flag is never set through the API; the owner connection sets it (synthetic setup only).
    await s.owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [u2]));
    const cookie = await loginAs(uCode, login);
    expect((await s.req('GET', '/api/admin/members', cookie)).statusCode).toBe(200);
    // Spec 048 D7: the tenant governs a platform-flagged member's tenant roles (audited).
    expect((await s.req('PUT', `/api/admin/members/${u2}/roles`, s.cookies.ua1!, { tenantRoles: [] })).statusCode).toBe(200);
    expect((await s.req('GET', '/api/admin/members', cookie)).statusCode).toBe(403);
    expect((await s.req('GET', '/api/admin/instances', cookie)).statusCode).toBe(403);
    // …and cannot disable it (platform.admin-member.status), nor can the demoted member restore the role.
    expect((await s.req('PUT', `/api/admin/members/${u2}/status`, s.cookies.ua1!, { status: 'disabled' })).statusCode).toBe(403);
    expect((await s.req('PUT', `/api/admin/members/${u2}/roles`, cookie, { tenantRoles: ['tenant_admin'] })).statusCode).toBe(403);
    // The platform interfaces stay open to it.
    expect((await s.req('GET', '/api/admin/tenants', cookie)).statusCode).toBe(200);
  });
});
