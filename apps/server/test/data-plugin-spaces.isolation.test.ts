// Spec 045 T005 (AC11): the data plugin space views — the tenant admin's per-install view (disabled spaces included,
// another tenant 404), the space owner's per-space view (same key set as the admin's, no source / credential fields,
// authorisation before lookup), effective roles as `putDataPluginSpaceRoles` computes them, and 503 over the caps.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataStack, type DataStack } from './data-stack.ts';

let s: DataStack;
let tenantInstall: string;
let spaceInstall: string;
let s2: string;
beforeAll(async () => {
  s = await dataStack('dps');
  const p = await s.publishData({ serverName: 'synth' });
  tenantInstall = await s.installData(p);
  await s.ready(tenantInstall);
  const q = await s.publishData({ serverName: 'synthb' });
  s2 = (await s.req('POST', '/api/admin/spaces', s.cookies.p1!, { name: `停用空间（合成）-${randomUUID().slice(0, 6)}` })).json().id as string;
  spaceInstall = await s.installData(q, 'space', s.spaceId);
  // s2 is a disabled space (owner connection, synthetic setup).
  await s.owner.withOwner((tx) => tx.query("update spaces set status = 'disabled' where id = $1", [s2]));
}, 300_000);
afterAll(async () => s?.close());

/** Recursive key paths of a JSON value (array elements merged). */
function keyPaths(v: unknown, prefix = ''): string[] {
  if (Array.isArray(v)) return [...new Set(v.flatMap((x) => keyPaths(x, `${prefix}[]`)))].toSorted();
  if (v === null || typeof v !== 'object') return [];
  return Object.entries(v).flatMap(([k, x]) => [`${prefix}.${k}`, ...keyPaths(x, `${prefix}.${k}`)]).toSorted();
}

const put = async (who: string, body: Record<string, unknown>) => {
  const r = await s.req('PUT', `/api/admin/spaces/${s.spaceId}/data-plugins/${tenantInstall}/roles`, s.cookies[who]!, body);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { effectiveRoles: string[] | null };
};
const view = async () => ((await s.req('GET', `/api/admin/spaces/${s.spaceId}/data-plugins`, s.cookies.owner!)).json() as { installId: string; ceilingRoles: unknown; roles: unknown; effectiveRoles: unknown }[]).find((x) => x.installId === tenantInstall)!;
const spaces = async () => ((await s.req('GET', `/api/admin/data-plugins/${tenantInstall}/spaces`, s.cookies.ta1!)).json() as { spaces: { spaceId: string; effectiveRoles: unknown }[] }).spaces.find((x) => x.spaceId === s.spaceId)!;
describe('AC11 数据插件的空间视图', () => {
  it('REQ-DP-009 数据插件的空间视图只对租户管理员且他租户 404', async () => {
    const r = await s.req('GET', `/api/admin/data-plugins/${tenantInstall}/spaces`, s.cookies.ta1!);
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { installId: string; spaces: { spaceId: string; spaceStatus: string; disabled: boolean; ceilingRoles: unknown; roles: unknown; effectiveRoles: unknown }[] };
    expect(body.installId).toBe(tenantInstall);
    expect(body.spaces.map((x) => x.spaceId)).toEqual(expect.arrayContaining([s.spaceId, s2]));
    expect(body.spaces.find((x) => x.spaceId === s2)!.spaceStatus).toBe('disabled');
    expect(body.spaces.find((x) => x.spaceId === s.spaceId)).toMatchObject({ spaceStatus: 'active', disabled: false, ceilingRoles: null, roles: null, effectiveRoles: null });
    // A space-scope install covers only its space.
    const sp = (await s.req('GET', `/api/admin/data-plugins/${spaceInstall}/spaces`, s.cookies.ta1!)).json() as { spaces: { spaceId: string }[] };
    expect(sp.spaces.map((x) => x.spaceId)).toEqual([s.spaceId]);
    // Others: space owner and member 403 (before lookup, also for a missing id), another tenant's admin 404, missing id 404.
    for (const who of ['owner', 'a']) {
      expect((await s.req('GET', `/api/admin/data-plugins/${tenantInstall}/spaces`, s.cookies[who]!)).statusCode, who).toBe(403);
      expect((await s.req('GET', `/api/admin/data-plugins/${randomUUID()}/spaces`, s.cookies[who]!)).statusCode, who).toBe(403);
    }
    expect((await s.req('GET', `/api/admin/data-plugins/${tenantInstall}/spaces`, s.cookies.ua1!)).statusCode).toBe(404);
    expect((await s.req('GET', `/api/admin/data-plugins/${randomUUID()}/spaces`, s.cookies.ta1!)).statusCode).toBe(404);
  });

  it('REQ-DP-003 空间负责人只见负责空间的数据插件且不见数据源与凭据引用', async () => {
    const admin = await s.req('GET', `/api/admin/spaces/${s.spaceId}/data-plugins`, s.cookies.ta1!);
    const owner = await s.req('GET', `/api/admin/spaces/${s.spaceId}/data-plugins`, s.cookies.owner!);
    expect([admin.statusCode, owner.statusCode]).toEqual([200, 200]);
    const a = admin.json() as Record<string, unknown>[];
    const o = owner.json() as Record<string, unknown>[];
    expect(o.map((x) => x.installId).toSorted()).toEqual([tenantInstall, spaceInstall].toSorted());
    // Same recursive key set for both roles, and nothing about sources or credentials.
    expect(keyPaths(o)).toEqual(keyPaths(a));
    const keys = keyPaths(o).join(' ');
    for (const banned of ['credential', 'dataSource', 'hostname', 'binding.', 'declaration', 'signature']) expect(keys, banned).not.toContain(banned);
    expect(keyPaths(o)).not.toContain('[].bindings');
    const t = o.find((x) => x.installId === tenantInstall) as { tools: { server: string; tool: string; level: string; purposes: string[] }[]; bindingsComplete: boolean };
    expect(t.bindingsComplete).toBe(true);
    expect(t.tools.length).toBeGreaterThan(0);
    for (const tool of t.tools) expect(Object.keys(tool).toSorted()).toEqual(['level', 'purposes', 'server', 'tool']);
    // Not owning the space (also a missing id): 403 with an Error body only; the admin gets 404 for a missing space.
    for (const id of [s2, randomUUID()]) {
      const r = await s.req('GET', `/api/admin/spaces/${id}/data-plugins`, s.cookies.owner!);
      expect(r.statusCode).toBe(403);
      expect(Object.keys(r.json()).toSorted()).toEqual(['code', 'message', 'traceId']);
    }
    expect((await s.req('GET', `/api/admin/spaces/${s.spaceId}/data-plugins`, s.cookies.a!)).statusCode).toBe(403);
    expect((await s.req('GET', `/api/admin/spaces/${randomUUID()}/data-plugins`, s.cookies.ta1!)).statusCode).toBe(404);
    expect((await s.req('GET', `/api/admin/spaces/${s.spaceId}/data-plugins`, s.cookies.ua1!)).statusCode).toBe(404);
  });

  it('REQ-DP-009 生效角色按上限与收窄求交，null 不限、空集拒绝', async () => {
    let r = await put('ta1', { ceilingRoles: ['doctor', 'member'] });
    expect((await view()).effectiveRoles).toEqual(r.effectiveRoles);
    r = await put('owner', { roles: ['doctor'] });
    expect(r.effectiveRoles).toEqual(['doctor']);
    expect((await view()).effectiveRoles).toEqual(['doctor']);
    expect((await spaces()).effectiveRoles).toEqual(['doctor']);
    r = await put('ta1', { ceilingRoles: [] });
    expect(r.effectiveRoles).toEqual([]);
    expect((await view()).effectiveRoles).toEqual([]);
    r = await put('ta1', { ceilingRoles: null });
    expect((await view()).effectiveRoles).toEqual(r.effectiveRoles);
  });

  it('REQ-DP-009 空间禁用超过上限时数据插件空间视图 503 不截断（规格 045 安全审查 L1）', async () => {
    const ids: string[] = [];
    await s.owner.withOwner(async (tx) => {
      const n = (await tx.query<{ n: number }>("select count(*)::int as n from plugin_installs where tenant_id = $1 and kind = 'disable' and scope = 'space'", [s.tenantId])).rows[0]!.n;
      for (let i = n; i <= 2000; i++) {
        const id = randomUUID();
        ids.push(id);
        await tx.query("insert into plugin_installs (id, tenant_id, kind, scope, space_id, package_name, created_by) values ($1, $2, 'disable', 'space', $3, $4, $5)", [id, s.tenantId, s.spaceId, `@dps/cap-${i}-${randomUUID().slice(0, 6)}`, s.members.ta1]);
      }
    });
    try {
      const r = await s.req('GET', `/api/admin/data-plugins/${tenantInstall}/spaces`, s.cookies.ta1!);
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('result-too-large');
    } finally {
      await s.owner.withOwner((tx) => tx.query('delete from plugin_installs where id = any($1)', [ids]));
    }
    expect((await s.req('GET', `/api/admin/data-plugins/${tenantInstall}/spaces`, s.cookies.ta1!)).statusCode).toBe(200);
  });

  it('REQ-DP-009 数据插件空间视图超过上限即 503 不截断', async () => {
    // 501 spaces in the tenant (owner connection, synthetic): both views refuse instead of truncating.
    await s.owner.withOwner(async (tx) => {
      const n = (await tx.query<{ n: number }>('select count(*)::int as n from spaces where tenant_id = $1', [s.tenantId])).rows[0]!.n;
      for (let i = n; i <= 500; i++) await tx.query('insert into spaces (tenant_id, name) values ($1, $2)', [s.tenantId, `合成空间-${i}-${randomUUID().slice(0, 6)}`]);
    });
    for (const [who, url] of [['ta1', `/api/admin/data-plugins/${tenantInstall}/spaces`], ['owner', `/api/admin/spaces/${s.spaceId}/data-plugins`]] as const) {
      const r = await s.req('GET', url, s.cookies[who]!);
      expect(r.statusCode, url).toBe(503);
      expect(r.json().code).toBe('result-too-large');
    }
  });
});
