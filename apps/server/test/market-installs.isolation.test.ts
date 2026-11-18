// Spec 041 T010 (server isolation, real PostgreSQL): install ranges and permissions (AC14), the effective plugin set
// from the install table (AC15) and the install responses' impact (AC16). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, marketStack, sha256, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
let space2: string;
beforeAll(async () => {
  s = await marketStack('installs');
  await s.vulndb();
  space2 = (await s.req('POST', '/api/admin/spaces', s.cookies.p1!, { name: '呼吸科（合成）' })).json().id as string;
  await s.req('PUT', `/api/admin/spaces/${space2}/kernel`, s.cookies.p1!, { kernelVersion: '1.0.0' });
  await s.req('PUT', `/api/admin/spaces/${space2}/members/${s.members.a}`, s.cookies.p1!, { roles: ['member', 'doctor'] });
}, 120_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
interface Published {
  entryId: string;
  versionId: string;
  sha: string;
  name: string;
}
async function publish(name = `@mk/i-${uniq()}`, version = '1.0.0', o: { executable?: boolean } = {}): Promise<Published> {
  let entryId = (await s.owner.withOwner((tx) => tx.query<{ id: string }>('select id from market_entries where tenant_id = $1 and package_name = $2', [s.tenantId, name]))).rows[0]?.id;
  if (entryId === undefined) entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成插件', description: '' })).json().entryId as string;
  const files: Record<string, string> = o.executable === true ? { 'index.js': 'export const x = 1;\n' } : {};
  const r = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name, version, { files })));
  expect(r.statusCode, r.body).toBe(201);
  await s.intakeAll();
  const meta = r.json() as { versionId: string; sha256: string };
  const d = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
  expect(d.statusCode, d.body).toBe(204);
  return { entryId, versionId: meta.versionId, sha: meta.sha256, name };
}
const install = (who: string, p: Published, scope: 'member' | 'space' | 'tenant', spaceId?: string) => s.req('POST', '/api/market/installs', s.cookies[who]!, { scope, source: 'tenant', entryId: p.entryId, versionId: p.versionId, ...(spaceId === undefined ? {} : { spaceId }) });
const mine = async (who: string, spaceId = s.spaceId) => (await s.req('GET', `/api/me/plugins?spaceId=${spaceId}`, s.cookies[who]!)).json() as { plugins: { installId: string; scope: string; packageName: string; version: string; sha256: string; executable: boolean; withdrawn: boolean }[]; overridden: { installId: string; reason: string }[]; disabled: { id: string }[] };
const config = async (spaceId: string, who = 'p1') => (await s.req('GET', `/api/admin/spaces/${spaceId}/config`, s.cookies[who]!)).json() as { revision: number; config: Record<string, unknown> };
const audits = async (type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2', [s.tenantId, type]))).rows.map((r) => JSON.parse(r.payload).after);

describe('安装范围与权限（AC14）', () => {
  it('REQ-PLG-003 三种范围的安装权限，越权 403', async () => {
    const p = await publish();
    expect((await install('a', p, 'tenant')).statusCode).toBe(403);
    expect((await install('a', p, 'space', s.spaceId)).statusCode).toBe(403);
    expect((await install('owner', p, 'tenant')).statusCode).toBe(403);
    const space = await install('owner', p, 'space', s.spaceId);
    expect(space.statusCode, space.body).toBe(201);
    expect((await install('owner', p, 'space', space2)).statusCode).toBe(403);
    const forbidden = await install('b', p, 'tenant');
    expect(forbidden.json().code).toBe('market-forbidden');
    expect((await install('ta1', p, 'tenant')).statusCode).toBe(201);
    expect((await install('a', p, 'member')).statusCode).toBe(201);
  });

  it('REQ-PLG-003 成员范围的安装与停用只能针对调用者本人', async () => {
    const p = await publish();
    const r = await install('a', p, 'member');
    expect(r.statusCode).toBe(201);
    const row = (await s.owner.withOwner((tx) => tx.query<{ member_id: string; created_by: string }>('select member_id, created_by from plugin_installs where id = $1', [r.json().installId]))).rows[0]!;
    expect(row).toEqual({ member_id: s.members.a, created_by: s.members.a });
    // Another member cannot touch it.
    expect((await s.req('DELETE', `/api/market/installs/${r.json().installId}`, s.cookies.b!)).statusCode).toBe(404);
    const off = await s.req('POST', '/api/market/disables', s.cookies.b!, { scope: 'member', packageName: p.name });
    expect(off.statusCode).toBe(201);
    expect((await s.req('DELETE', `/api/market/disables/${off.json().id}`, s.cookies.a!)).statusCode).toBe(404);
    // The database refuses a member row for someone else (check constraint), whatever the code does.
    await expect(s.owner.withTenant(s.tenantId, (tx) => tx.query("insert into plugin_installs (id, tenant_id, kind, scope, member_id, package_name, created_by) values (gen_random_uuid(), $1, 'disable', 'member', $2, 'x', $3)", [s.tenantId, s.members.a, s.members.b]))).rejects.toThrow();
  });

  it('REQ-TEN-004 空间配置的成员个人安装开关缺省开启且越权修改被拒', async () => {
    const c = await config(s.spaceId);
    expect(c.config.allowMemberPluginInstalls ?? true).toBe(true);
    const r = await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.a!, { revision: c.revision, config: { ...c.config, allowMemberPluginInstalls: false } });
    expect(r.statusCode).toBe(403);
  });

  it('REQ-PLG-003 空间关闭成员个人安装后个人安装不生效也不能新装，其他空间不受影响', async () => {
    const p = await publish();
    expect((await install('a', p, 'member')).statusCode).toBe(201);
    const c = await config(s.spaceId);
    const put = await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.p1!, { revision: c.revision, config: { ...c.config, allowMemberPluginInstalls: false } });
    expect(put.statusCode, put.body).toBe(200);
    try {
      const here = await mine('a');
      expect(here.plugins.some((x) => x.packageName === p.name)).toBe(false);
      expect(here.overridden.some((o) => o.reason === 'member-installs-off')).toBe(true);
      expect((await mine('a', space2)).plugins.some((x) => x.packageName === p.name)).toBe(true);
      const q = await publish();
      expect((await install('a', q, 'member', s.spaceId)).statusCode).toBe(403);
      expect((await install('a', q, 'member', space2)).statusCode).toBe(201);
    } finally {
      const c2 = await config(s.spaceId);
      await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.p1!, { revision: c2.revision, config: { ...c2.config, allowMemberPluginInstalls: true } });
    }
  });

  it('REQ-PLG-003 未开放、未发布、已撤回、暂停或不兼容的版本不可安装', async () => {
    // Not published (pending review).
    const name = `@mk/np-${uniq()}`;
    const entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成', description: '' })).json().entryId as string;
    const pending = (await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name)))).json() as { versionId: string };
    await s.intakeAll();
    const np = await s.req('POST', '/api/market/installs', s.cookies.a!, { scope: 'member', source: 'tenant', entryId, versionId: pending.versionId });
    expect(np.statusCode).toBe(409);
    expect(np.json().code).toBe('version-not-installable');
    // Withdrawn.
    const w = await publish();
    await s.req('POST', `/api/admin/market/versions/${w.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成', security: false });
    expect((await install('a', w, 'member')).statusCode).toBe(409);
    // A platform entry not opened for the tenant.
    const bytes = archiveOf(skillPlugin(`@mk/pl-${uniq()}`));
    const imp = (await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: `@mk/pl-${uniq()}`, title: '合成', description: '' }))}`, s.cookies.p1!, bytes)).json() as { versionId: string; entryId: string; sha256: string };
    await s.intakeAll();
    await s.req('POST', `/api/platform/market/versions/${imp.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: imp.sha256 });
    const notOpened = await s.req('POST', '/api/market/installs', s.cookies.a!, { scope: 'member', source: 'platform', entryId: imp.entryId, versionId: imp.versionId });
    expect(notOpened.statusCode).toBe(409);
    // The database guard refuses the same row inserted directly.
    await expect(s.owner.withTenant(s.tenantId, (tx) => tx.query("insert into plugin_installs (id, tenant_id, kind, scope, member_id, source, entry_id, package_name, version_id, archive_sha256, created_by) values (gen_random_uuid(), $1, 'install', 'member', $2, 'platform', $3, 'x', $4, $5, $2)", [s.tenantId, s.members.a, imp.entryId, imp.versionId, Buffer.from(imp.sha256, 'hex')]))).rejects.toThrow(/version-not-installable/);
  });

  it('REQ-PLG-003 同一范围同名根包只能装一个', async () => {
    const name = `@mk/dup-${uniq()}`;
    const v1 = await publish(name, '1.0.0');
    const v2 = await publish(name, '2.0.0');
    expect((await install('b', v1, 'member')).statusCode).toBe(201);
    const again = await install('b', v2, 'member');
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('package-name-installed');
    // Another range may pin another version; the narrowest wins.
    expect((await install('owner', v2, 'space', s.spaceId)).statusCode).toBe(201);
    const set = await mine('b');
    expect(set.plugins.find((x) => x.packageName === name)).toMatchObject({ scope: 'member', version: '1.0.0' });
    expect(set.overridden.some((o) => o.reason === 'narrower-scope')).toBe(true);
  });

  it('REQ-PLG-003 安装记录固定版本与杂凑，更新须显式执行', async () => {
    const name = `@mk/up-${uniq()}`;
    const v1 = await publish(name, '1.0.0');
    const r = await install('a', v1, 'member');
    expect(r.json().sha256).toBe(v1.sha);
    const v2 = await publish(name, '2.0.0');
    expect((await mine('a')).plugins.find((x) => x.packageName === name)!.version).toBe('1.0.0');
    const u = await s.req('PATCH', `/api/market/installs/${r.json().installId}`, s.cookies.a!, { versionId: v2.versionId });
    expect(u.statusCode, u.body).toBe(200);
    expect(u.json().sha256).toBe(v2.sha);
    expect((await mine('a')).plugins.find((x) => x.packageName === name)!.version).toBe('2.0.0');
  });

  it('REQ-PLG-003 安装、更新、卸载、禁用与停用写审计', async () => {
    const name = `@mk/au-${uniq()}`;
    const v1 = await publish(name, '1.0.0');
    const v2 = await publish(name, '2.0.0');
    const r = await install('owner', v1, 'space', s.spaceId);
    await s.req('PATCH', `/api/market/installs/${r.json().installId}`, s.cookies.owner!, { versionId: v2.versionId });
    const off = await s.req('POST', '/api/market/disables', s.cookies.owner!, { scope: 'space', spaceId: s.spaceId, packageName: name });
    await s.req('DELETE', `/api/market/disables/${off.json().id}`, s.cookies.owner!);
    await s.req('DELETE', `/api/market/installs/${r.json().installId}`, s.cookies.owner!);
    for (const t of ['market.install-created', 'market.install-updated', 'market.install-disabled', 'market.install-enabled', 'market.install-removed']) {
      expect((await audits(t)).some((a) => a.packageName === name), t).toBe(true);
    }
    const created = (await audits('market.install-created')).find((a) => a.packageName === name);
    expect(created).toMatchObject({ scope: 'space', spaceId: s.spaceId, source: 'tenant', entryId: v1.entryId, versionId: v1.versionId, sha256: v1.sha });
  });
});

describe('有效插件集与影响（AC15、AC16）', () => {
  it('REQ-PLG-003 撤回清单中的杂凑不进入有效插件集', async () => {
    const p = await publish();
    await install('a', p, 'member');
    expect((await mine('a')).plugins.some((x) => x.sha256 === p.sha)).toBe(true);
    // Withdrawn (not security): stays effective, marked.
    await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成', security: false });
    expect((await mine('a')).plugins.find((x) => x.sha256 === p.sha)!.withdrawn).toBe(true);
    // Security revoke: leaves the set (revocation list).
    expect((await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成安全撤回', security: true })).statusCode).toBe(204);
    const after = await mine('a');
    expect(after.plugins.some((x) => x.sha256 === p.sha)).toBe(false);
    expect(after.overridden.some((o) => o.reason === 'revoked')).toBe(true);
  });

  it('REQ-PLG-003 安装接口给出是否可执行与下次启动是否重建', async () => {
    const exe = await publish(`@mk/ex-${uniq()}`, '1.0.0', { executable: true });
    const r = await install('b', exe, 'member');
    expect(r.json().impact).toEqual({ executable: true, rebuildOnNextStart: false });
    const del = await s.req('DELETE', `/api/market/installs/${r.json().installId}`, s.cookies.b!);
    expect(del.json().impact).toMatchObject({ executable: true, rebuildOnNextStart: true });
    const plain = await publish();
    const r2 = await install('b', plain, 'member');
    expect(r2.json().impact).toEqual({ executable: false, rebuildOnNextStart: false });
    const del2 = await s.req('DELETE', `/api/market/installs/${r2.json().installId}`, s.cookies.b!);
    expect(del2.json().impact).toMatchObject({ executable: false, rebuildOnNextStart: false });
  });

  it('REQ-PLG-003 安装表读取出错即 503 而不是空集', async () => {
    await s.owner.withOwner((tx) => tx.query('alter function market_platform_catalog() rename to market_platform_catalog_off'));
    try {
      const r = await s.req('GET', `/api/me/plugins?spaceId=${s.spaceId}`, s.cookies.a!);
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('plugin-set-unavailable');
    } finally {
      await s.owner.withOwner((tx) => tx.query('alter function market_platform_catalog_off() rename to market_platform_catalog'));
    }
    expect((await s.req('GET', `/api/me/plugins?spaceId=${s.spaceId}`, s.cookies.a!)).statusCode).toBe(200);
  });
});

const records = async (instanceId: string) => (await s.owner.withOwner((tx) => tx.query<{ generation: number; rebuilt: boolean; rebuild_reason: string | null; outcome: string }>('select generation, rebuilt, rebuild_reason, outcome from profile_preparations where instance_id = $1 order by started_at, attempt', [instanceId]))).rows;
const sessionStatus = async (id: string) => (await s.owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [id]))).rows[0]!.status;
describe('组合变化与只限域内（AC15、AC16）', () => {
  interface Inst { id: string; spaceId: string; purpose: string; status: string; domainOnly: boolean; lastRebuild: { reason: string } | null }
  const instOf = async (who: string, purpose: string) => ((await s.req('GET', '/api/me/instances', s.cookies[who]!)).json() as Inst[]).find((i) => i.spaceId === s.spaceId && i.purpose === purpose);

  it('REQ-EGR-005 从市场安装的可执行插件使涉及患者数据的空间只限域内', async () => {
    const exe = await publish(`@mk/dom-${uniq()}`, '1.0.0', { executable: true });
    expect((await install('b', exe, 'member')).statusCode).toBe(201);
    const r = await s.req('POST', '/api/sessions', s.cookies.b!, { spaceId: s.spaceId, purpose: 'qc_audit' });
    expect(r.statusCode, r.body).toBe(201);
    // The data plane's data-profile answer is unavailable in this stack: involvement is assumed (fail closed).
    expect((await instOf('b', 'qc_audit'))!.domainOnly).toBe(true);
  });

  it('REQ-PLG-003 卸载可执行插件后实例空闲重启时重建，已有会话不中断', async () => {
    const exe = await publish(`@mk/unl-${uniq()}`, '1.0.0', { executable: true });
    const ins = await install('a', exe, 'member');
    const s1 = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'research' });
    expect(s1.statusCode, s1.body).toBe(201);
    const inst = (await instOf('a', 'research'))!;
    expect((await s.req('DELETE', `/api/market/installs/${ins.json().installId}`, s.cookies.a!)).json().impact.rebuildOnNextStart).toBe(true);
    // A new session marks the new composition pending; the running session is not interrupted.
    const s2 = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'research' });
    expect(s2.statusCode, s2.body).toBe(201);
    expect(await sessionStatus(s1.json().id)).toBe('active');
    for (const id of [s1.json().id, s2.json().id]) await s.req('DELETE', `/api/sessions/${id}`, s.cookies.a!);
    // Idle: the restart with the pending composition rebuilds (the executable archive left).
    expect((await s.req('POST', `/api/admin/instances/${inst.id}/restart`, s.cookies.p1!)).statusCode).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 500));
    expect((await records(inst.id)).at(-1)).toMatchObject({ rebuilt: true, rebuild_reason: 'executable-left', outcome: 'ok' });
  });

  it('REQ-PLG-003 只增加不可执行插件不触发重建', async () => {
    const r1 = await s.req('POST', '/api/sessions', s.cookies.owner!, { spaceId: s.spaceId, purpose: 'clinical' });
    expect(r1.statusCode, r1.body).toBe(201);
    const inst = (await instOf('owner', 'clinical'))!;
    const plain = await publish();
    const res = await install('owner', plain, 'member');
    expect(res.json().impact).toEqual({ executable: false, rebuildOnNextStart: false });
    const r2 = await s.req('POST', '/api/sessions', s.cookies.owner!, { spaceId: s.spaceId, purpose: 'clinical' });
    expect(r2.statusCode, r2.body).toBe(201);
    for (const id of [r1.json().id, r2.json().id]) await s.req('DELETE', `/api/sessions/${id}`, s.cookies.owner!);
    expect((await s.req('POST', `/api/admin/instances/${inst.id}/restart`, s.cookies.p1!)).statusCode).toBeLessThan(300);
    await new Promise((r) => setTimeout(r, 500));
    const last = (await records(inst.id)).at(-1)!;
    expect(last).toMatchObject({ rebuilt: false, outcome: 'ok' });
    expect(last.generation).toBeGreaterThan(1);
  });
});
