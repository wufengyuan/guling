// Spec 045 T005 (AC10): the console's tenant install list — per-role results without member or row disables, authorisation
// before lookup, strict cursors that never widen visibility, instances in use from current generations only, the latest
// version from the visible set, and 503 instead of partial results. Synthetic data only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { archiveOf, marketStack, sha256, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
let s2: string;
const uniq = () => randomBytes(4).toString('hex');
interface Inst { installId: string; scope: string; spaceId: string | null; member: { id: string } | null; packageName: string; title: string | null; state: string; instancesInUse: number; canManage: boolean; latestVersionId: string | null; latestVersion: string | null; versionId: string; sha256: string }
interface Page { installs: Inst[]; disables: { disableId: string; spaceId: string; packageName: string; canManage: boolean }[]; nextCursor: string | null }
const list = async (who: string, q = '') => s.req('GET', `/api/admin/market/installs${q}`, s.cookies[who]!);
const page = async (who: string, q = '') => {
  const r = await list(who, q);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Page;
};

async function publishTenant(name: string, version: string, entryId?: string): Promise<{ entryId: string; versionId: string; sha: string }> {
  const e = entryId ?? (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成插件', description: '' })).json().entryId as string;
  const up = await s.upload(`/api/admin/market/entries/${e}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name, version)));
  expect(up.statusCode, up.body).toBe(201);
  const meta = up.json() as { versionId: string; sha256: string };
  await s.intakeAll();
  const d = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
  expect(d.statusCode, d.body).toBe(204);
  return { entryId: e, versionId: meta.versionId, sha: meta.sha256 };
}
const install = async (who: string, body: Record<string, unknown>) => {
  const r = await s.req('POST', '/api/market/installs', s.cookies[who]!, body);
  expect(r.statusCode, r.body).toBe(201);
  return r.json().installId as string;
};
/** A synthetic personal instance (owner connection) whose current generation holds `shas`. */
async function instance(o: { member: string; space: string; status: 'ready' | 'stopped' | 'starting'; shas: string[]; generation?: number; stale?: boolean }): Promise<string> {
  const id = `ti-${randomUUID().slice(0, 12)}`;
  const gen = o.generation ?? 1;
  await s.owner.withOwner(async (tx) => {
    await tx.query(`insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, capability_policy, profile_generation)
      values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, 'clinical', $6, $7, 'personal', $8)`, [id, s.tenantId, `ti-host-${uniq()}`, o.member, o.space, createHash('sha256').update(id).digest(), o.status, gen]);
    // `stale`: the archive is only in an older generation; the current one is empty.
    const prep = async (g: number, plugins: unknown[]) => tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, outcome, finished_at)
      values ($1, $2, $3, $4, 1, '1.0.0', 'personal', $5, $6, 'ok', now())`, [randomUUID(), s.tenantId, id, g, createHash('sha256').update(`${id}${g}`).digest(), JSON.stringify(plugins)]);
    const plugins = o.shas.map((sha) => ({ sha256: sha, name: 'n', version: '1.0.0', executable: false }));
    if (o.stale) {
      await prep(gen - 1, plugins);
      await prep(gen, []);
    } else await prep(gen, plugins);
  });
  return id;
}

let X: { entryId: string; versionId: string; sha: string; name: string };
let Y: { entryId: string; versionId: string; sha: string; name: string };
let Z: { entryId: string; versionId: string; sha: string; name: string };
let V: { entryId: string; versionId: string; sha: string; name: string };
const ids: Record<string, string> = {};

beforeAll(async () => {
  s = await marketStack('tin');
  await s.vulndb();
  // A second space, not owned by `owner`.
  s2 = (await s.req('POST', '/api/admin/spaces', s.cookies.p1!, { name: `外科（合成）-${uniq()}` })).json().id as string;
  await s.req('PUT', `/api/admin/spaces/${s2}/kernel`, s.cookies.p1!, { kernelVersion: '1.0.0' });
  await s.req('PUT', `/api/admin/spaces/${s2}/members/${s.members.b}`, s.cookies.p1!, { roles: ['member'] });
  const nX = `@tin/x-${uniq()}`;
  X = { ...(await publishTenant(nX, '1.0.0')), name: nX };
  // Newer versions of X: 1.1.0 published, 1.2.0 withdrawn, 1.3.0 security revoked → the latest visible is 1.1.0.
  const x11 = await publishTenant(nX, '1.1.0', X.entryId);
  ids.x11 = x11.versionId;
  const x12 = await publishTenant(nX, '1.2.0', X.entryId);
  expect((await s.req('POST', `/api/admin/market/versions/${x12.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成撤回', security: false })).statusCode).toBe(204);
  const x13 = await publishTenant(nX, '1.3.0', X.entryId);
  expect((await s.req('POST', `/api/admin/market/versions/${x13.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成安全撤回', security: true })).statusCode).toBe(204);
  const nY = `@tin/y-${uniq()}`;
  Y = { ...(await publishTenant(nY, '1.0.0')), name: nY };
  const nZ = `@tin/z-${uniq()}`;
  Z = { ...(await publishTenant(nZ, '1.0.0')), name: nZ };
  const nV = `@tin/v-${uniq()}`;
  V = { ...(await publishTenant(nV, '1.0.0')), name: nV };
  ids.tenant = await install('ta1', { scope: 'tenant', source: 'tenant', entryId: X.entryId, versionId: X.versionId });
  ids.space = await install('owner', { scope: 'space', spaceId: s.spaceId, source: 'tenant', entryId: Y.entryId, versionId: Y.versionId });
  ids.member = await install('a', { scope: 'member', spaceId: s.spaceId, source: 'tenant', entryId: Z.entryId, versionId: Z.versionId });
  ids.other = await install('ta1', { scope: 'space', spaceId: s2, source: 'tenant', entryId: V.entryId, versionId: V.versionId });
  // A member disable (never listed) and a space disable.
  expect((await s.req('POST', '/api/market/disables', s.cookies.a!, { scope: 'member', packageName: `@tin/never-${uniq()}` })).statusCode).toBe(201);
  const sd = await s.req('POST', '/api/market/disables', s.cookies.owner!, { scope: 'space', spaceId: s.spaceId, packageName: `@tin/off-${uniq()}` });
  expect(sd.statusCode, sd.body).toBe(201);
  ids.spaceDisable = sd.json().id as string;
}, 600_000);
afterAll(async () => s?.close());

const n = (p: Page, id: string) => p.installs.find((i) => i.installId === id)!.instancesInUse;
describe('AC10 租户安装列表', () => {
  it('REQ-PLG-003 租户安装列表按角色返回且不含成员停用与按行停用', async () => {
    const admin = await page('ta1');
    const mine = admin.installs.filter((i) => Object.values(ids).includes(i.installId));
    expect(mine.map((i) => i.installId).toSorted()).toEqual([ids.tenant, ids.space, ids.member, ids.other].toSorted());
    expect(mine.find((i) => i.installId === ids.member)!.member?.id).toBe(s.members.a);
    expect(mine.find((i) => i.installId === ids.member)!.canManage).toBe(false);
    expect(mine.find((i) => i.installId === ids.tenant)!.canManage).toBe(true);
    // The response follows the document exactly (no extra keys).
    const schema = (loadOpenApi('admin-console') as unknown as { components: { schemas: { TenantInstall: { required: string[] } } } }).components.schemas.TenantInstall;
    for (const i of admin.installs) expect(Object.keys(i).toSorted()).toEqual([...schema.required].toSorted());
    // Space owner: the owned space's installs and tenant installs only, never member installs or other spaces.
    const owner = await page('owner');
    expect(owner.installs.map((i) => i.installId).toSorted()).toEqual([ids.tenant, ids.space].toSorted());
    expect(owner.installs.find((i) => i.installId === ids.tenant)!.canManage).toBe(false);
    expect(owner.installs.find((i) => i.installId === ids.space)!.canManage).toBe(true);
    // Disables: the space disable only (the member disable is never listed).
    const d = await page('ta1', '?list=disables');
    expect(d.installs).toEqual([]);
    expect(d.disables.map((x) => x.disableId)).toEqual([ids.spaceDisable]);
    expect((await page('owner', '?list=disables')).disables.map((x) => x.disableId)).toEqual([ids.spaceDisable]);
    // A member: 403; another tenant's admin: none of this tenant's rows (RLS).
    expect((await list('a')).statusCode).toBe(403);
    expect((await list('a')).json().code).toBe('market-forbidden');
    const u = await page('ua1');
    expect(u.installs.some((i) => Object.values(ids).includes(i.installId))).toBe(false);
  });

  it('REQ-PLG-003 空间负责人越权的筛选在查找之前即 403', async () => {
    const bodies: string[] = [];
    for (const q of ['?scope=member', `?spaceId=${s2}`, `?spaceId=${randomUUID()}`, `?list=disables&spaceId=${s2}`, `?list=disables&spaceId=${randomUUID()}`]) {
      const r = await list('owner', q);
      expect(r.statusCode, q).toBe(403);
      bodies.push(JSON.stringify({ ...r.json(), traceId: '' }));
    }
    // No existence difference: an existing and a missing space give the same body.
    expect(new Set(bodies).size).toBe(1);
    expect((await page('owner', `?spaceId=${s.spaceId}`)).installs.map((i) => i.installId)).toEqual([ids.space]);
  });

  it('REQ-PLG-003 安装列表的游标严格解析且不能扩大可见范围', async () => {
    // 101 space disables in the owned space and 5 in the other space (owner connection, synthetic): page 1 + cursor.
    await s.owner.withOwner(async (tx) => {
      for (let i = 0; i < 101; i++) await tx.query("insert into plugin_installs (id, tenant_id, kind, scope, space_id, package_name, created_by) values ($1, $2, 'disable', 'space', $3, $4, $5)", [randomUUID(), s.tenantId, s.spaceId, `@tin/p-${String(i).padStart(3, '0')}-${uniq()}`, s.members.ta1]);
      for (let i = 0; i < 5; i++) await tx.query("insert into plugin_installs (id, tenant_id, kind, scope, space_id, package_name, created_by) values ($1, $2, 'disable', 'space', $3, $4, $5)", [randomUUID(), s.tenantId, s2, `@tin/q-${i}-${uniq()}`, s.members.ta1]);
    });
    const p1 = await page('ta1', '?list=disables');
    expect(p1.disables).toHaveLength(100);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await page('ta1', `?list=disables&cursor=${p1.nextCursor}`);
    const all = [...p1.disables, ...p2.disables];
    expect(new Set(all.map((x) => x.disableId)).size).toBe(all.length);
    expect(all.length).toBe(102 + 5);
    // The owner with the admin's cursor still only sees the owned space.
    const o2 = await page('owner', `?list=disables&cursor=${p1.nextCursor}`);
    expect(o2.disables.every((x) => x.spaceId === s.spaceId)).toBe(true);
    // Tampered, truncated, wrong list or filter: 400.
    const c = p1.nextCursor!;
    const flipped = c.slice(0, 10) + (c[10] === 'A' ? 'B' : 'A') + c.slice(11);
    for (const q of [`?list=disables&cursor=${c.slice(0, -4)}`, `?list=disables&cursor=${flipped}`, `?cursor=${c}`, `?list=disables&packageName=@tin/x&cursor=${c}`, `?list=disables&cursor=${'A'.repeat(641)}`, '?list=disables&cursor=%2F%2E']) {
      expect((await list('ta1', q)).statusCode, q).toBe(400);
    }
  });

  it('REQ-PLG-003 使用中的实例数只计覆盖范围内运行中且当前代含该杂凑的实例', async () => {
    // Member a in the owned space: ready, current generation holds X (tenant) and Y (space) → counted.
    await instance({ member: s.members.a!, space: s.spaceId, status: 'ready', shas: [X.sha, Y.sha, Z.sha] });
    // Stopped, stale generation and another member's / space's instances.
    await instance({ member: s.members.b!, space: s.spaceId, status: 'stopped', shas: [X.sha, Y.sha] });
    await instance({ member: s.members.b!, space: s.spaceId, status: 'ready', shas: [X.sha, Y.sha], generation: 2, stale: true });
    await instance({ member: s.members.b!, space: s2, status: 'ready', shas: [X.sha, V.sha, Z.sha] });
    const admin = await page('ta1');
    expect([n(admin, ids.tenant!), n(admin, ids.space!), n(admin, ids.member!), n(admin, ids.other!)]).toEqual([2, 1, 1, 1]);
    // The owner: the tenant install counts only instances in the owned space.
    const owner = await page('owner');
    expect([n(owner, ids.tenant!), n(owner, ids.space!)]).toEqual([1, 1]);
  });

  it('REQ-PLG-003 可更新版本只取本租户可见的版本', async () => {
    const admin = await page('ta1');
    const x = admin.installs.find((i) => i.installId === ids.tenant)!;
    expect([x.state, x.latestVersionId, x.latestVersion]).toEqual(['active', ids.x11, '1.1.0']);
    // A platform install whose entry is then closed: not-opened, no title, no latest version.
    const nP = `@tin/plat-${uniq()}`;
    const bytes = archiveOf(skillPlugin(nP));
    const imp = await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: nP, title: '平台合成插件', description: '' }))}`, s.cookies.p1!, bytes);
    expect(imp.statusCode, imp.body).toBe(201);
    const pm = imp.json() as { versionId: string; entryId: string; sha256: string };
    await s.intakeAll();
    expect((await s.req('POST', `/api/platform/market/versions/${pm.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: pm.sha256 })).statusCode).toBe(204);
    const opening = await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: pm.entryId });
    expect(opening.statusCode, opening.body).toBe(201);
    const pi = await install('ta1', { scope: 'tenant', source: 'platform', entryId: pm.entryId, versionId: pm.versionId });
    expect((await page('ta1')).installs.find((i) => i.installId === pi)!.title).toBe('平台合成插件');
    expect((await s.req('DELETE', `/api/admin/market/platform-openings/${opening.json().openingId}`, s.cookies.ta1!)).statusCode).toBe(204);
    const closed = (await page('ta1')).installs.find((i) => i.installId === pi)!;
    expect([closed.state, closed.title, closed.latestVersionId]).toEqual(['not-opened', null, null]);
  });

  it('REQ-PLG-003 安装列表读取失败即 503 不返回部分结果', async () => {
    const repo = (s.deps.installsAdmin as unknown as { repo: { instancesInUse: (...a: unknown[]) => Promise<unknown> } }).repo;
    const real = repo.instancesInUse;
    repo.instancesInUse = async () => {
      throw new Error('profile_preparations read failed (test)');
    };
    try {
      const r = await list('ta1');
      expect(r.statusCode).toBe(503);
      expect(Object.keys(r.json()).toSorted()).toEqual(['code', 'message', 'traceId']);
      expect(r.json().code).toBe('plugin-set-unavailable');
    } finally {
      repo.instancesInUse = real;
    }
  });
});
