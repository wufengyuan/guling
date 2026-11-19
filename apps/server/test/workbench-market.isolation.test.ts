// Spec 042 (server isolation, real PostgreSQL): the workbench fields of `me/plugins` (AC3), the catalog's install state
// (AC4), member row disables (AC6) and `dryRun` previews (AC7). Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeBaseRows } from '@guling/kernel-contract';
import { archiveOf, marketStack, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('wbmarket');
  await s.vulndb();
}, 120_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
interface Published {
  entryId: string;
  versionId: string;
  sha: string;
  name: string;
}
async function publish(name = `@mk/w-${uniq()}`, version = '1.0.0'): Promise<Published> {
  let entryId = (await s.owner.withOwner((tx) => tx.query<{ id: string }>('select id from market_entries where tenant_id = $1 and package_name = $2', [s.tenantId, name]))).rows[0]?.id;
  if (entryId === undefined) entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成工作台插件', description: '合成说明' })).json().entryId as string;
  const r = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name, version, { files: { 'index.js': 'export const x = 1;\n' } })));
  expect(r.statusCode, r.body).toBe(201);
  await s.intakeAll();
  const meta = r.json() as { versionId: string; sha256: string };
  const d = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
  expect(d.statusCode, d.body).toBe(204);
  return { entryId, versionId: meta.versionId, sha: meta.sha256, name };
}
const install = (who: string, p: Published, scope: 'member' | 'space' | 'tenant' = 'member', q = '') =>
  s.req('POST', `/api/market/installs${q}`, s.cookies[who]!, { scope, source: 'tenant', entryId: p.entryId, versionId: p.versionId, ...(scope === 'space' ? { spaceId: s.spaceId } : {}) });
const rowOf = (p: Published) => `fx-${p.name.split('/').pop()}`;
interface Mine {
  plugins: { installId: string; packageName: string; title: string; status: string; canManage: boolean; rows: { id: string; defaultEnabled: boolean }[]; latestVersion: string | null; notes: string[]; contentKinds: string[] }[];
  overridden: { installId: string; title?: string; canManage?: boolean }[];
  disabled: { id: string; canManage?: boolean }[];
  disabledPlugins: { installId: string; title: string; disabledBy: string; disableId: string; canManage: boolean }[];
  disabledRows: { id: string; packageName: string; rowId: string; active: boolean }[];
  installScopes: string[];
}
const mine = async (who: string) => {
  const r = await s.req('GET', `/api/me/plugins?spaceId=${s.spaceId}`, s.cookies[who]!);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as Mine;
};
const auditCount = async (type: string) => Number((await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*) as n from audit_events where tenant_id = $1 and type = $2', [s.tenantId, type]))).rows[0]!.n);
const audits = async (type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2', [s.tenantId, type]))).rows.map((r) => JSON.parse(r.payload).after);
const rowDisable = (who: string, p: Published, rowId: string, extra: Record<string, unknown> = {}, q = '') => s.req('POST', `/api/market/disables${q}`, s.cookies[who]!, { scope: 'member', spaceId: s.spaceId, packageName: p.name, rowId, ...extra });

describe('我的插件（AC3）', () => {
  it('REQ-PLG-003 我的插件列出标题、状态、行与可用的安装范围', async () => {
    const p = await publish();
    expect((await install('a', p)).statusCode).toBe(201);
    const m = await mine('a');
    const card = m.plugins.find((x) => x.packageName === p.name)!;
    expect(card).toMatchObject({ title: '合成工作台插件', status: 'active', canManage: true, latestVersion: null });
    expect(card.rows).toEqual([{ id: rowOf(p), defaultEnabled: true }]);
    expect(card.contentKinds).toContain('skill');
    expect(m.installScopes).toEqual(['member']);
    expect((await mine('owner')).installScopes).toEqual(['member', 'space']);
    // A newer installable version shows as an update.
    await publish(p.name, '1.1.0');
    expect((await mine('a')).plugins.find((x) => x.packageName === p.name)!.latestVersion).toBe('1.1.0');
    // A running instance whose generation lacks a newly installed plugin: "重启后生效".
    const session = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'clinical' });
    expect(session.statusCode, session.body).toBe(201);
    const q = await publish();
    expect((await install('a', q)).statusCode).toBe(201);
    const after = await mine('a');
    expect(after.plugins.find((x) => x.packageName === q.name)!.status).toBe('pending-restart');
    expect(after.plugins.find((x) => x.packageName === p.name)!.status).toBe('active');
  });

  it('REQ-PLG-003 停用与被覆盖的安装带卡片字段', async () => {
    const p = await publish();
    expect((await install('owner', p, 'space')).statusCode).toBe(201);
    const off = await s.req('POST', '/api/market/disables', s.cookies.b!, { scope: 'member', packageName: p.name });
    expect(off.statusCode).toBe(201);
    const m = await mine('b');
    expect(m.disabledPlugins.find((x) => x.disableId === off.json().id)).toMatchObject({ title: '合成工作台插件', disabledBy: 'member', canManage: true });
    expect(m.disabled.find((x) => x.id === off.json().id)!.canManage).toBe(true);
    // The member's own install of the same package overrides the space install: the space card is in `overridden`.
    expect((await install('a', p)).statusCode).toBe(201);
    const ma = await mine('a');
    expect(ma.overridden.find((o) => o.title === '合成工作台插件')).toMatchObject({ canManage: false });
  });
});

describe('目录的安装状态（AC4）', () => {
  it('REQ-PLG-002 目录按当前空间给出安装、已安装、有新版本与不兼容状态', async () => {
    const installed = await publish();
    const fresh = await publish();
    const updatable = await publish();
    const suspended = await publish();
    const disabled = await publish();
    expect((await install('b', installed)).statusCode).toBe(201);
    expect((await install('b', updatable)).statusCode).toBe(201);
    expect((await install('b', disabled)).statusCode).toBe(201);
    expect((await s.req('POST', '/api/market/disables', s.cookies.b!, { scope: 'member', packageName: disabled.name })).statusCode).toBe(201);
    await publish(updatable.name, '2.0.0');
    await s.owner.withOwner((tx) => tx.query('update market_versions set install_suspended = true where id = $1', [suspended.versionId]));
    const states = new Map<string, string>();
    let cursor: string | null = null;
    do {
      const r = await s.req('GET', `/api/market/entries?spaceId=${s.spaceId}${cursor ? `&cursor=${cursor}` : ''}`, s.cookies.b!);
      expect(r.statusCode, r.body).toBe(200);
      const body = r.json() as { entries: { entryId: string; installState: string }[]; nextCursor: string | null };
      for (const e of body.entries) states.set(e.entryId, e.installState);
      cursor = body.nextCursor;
    } while (cursor !== null);
    expect(states.get(installed.entryId)).toBe('installed');
    expect(states.get(fresh.entryId)).toBe('install');
    expect(states.get(updatable.entryId)).toBe('update');
    expect(states.get(suspended.entryId)).toBe('incompatible');
    expect(states.get(disabled.entryId)).toBe('installed');
    // Without a space: no install state; a space the caller cannot enter: 403 like every space interface.
    expect(((await s.req('GET', '/api/market/entries', s.cookies.b!)).json() as { entries: Record<string, unknown>[] }).entries.every((e) => e.installState === undefined)).toBe(true);
    expect((await s.req('GET', `/api/market/entries?spaceId=${randomUUID()}`, s.cookies.b!)).statusCode).toBe(403);
  });
});

describe('按行停用（AC6）', () => {
  it('REQ-PLG-003 成员只能对自己按行停用，行须属于该插件的参考行', async () => {
    const p = await publish();
    expect((await install('a', p)).statusCode).toBe(201);
    const before = await auditCount('market.row-disabled');
    const ok = await rowDisable('a', p, rowOf(p));
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().impact).toMatchObject({ executable: true, rebuildOnNextStart: true });
    expect(await auditCount('market.row-disabled')).toBe(before + 1);
    expect((await audits('market.row-disabled')).at(-1)).toMatchObject({ memberId: s.members.a, spaceId: s.spaceId, packageName: p.name, rowId: rowOf(p) });
    // The same row again: the existing record, 200, no second audit.
    const again = await rowDisable('a', p, rowOf(p));
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(ok.json().id);
    expect(await auditCount('market.row-disabled')).toBe(before + 1);
    // Space scope, no space, a row outside the plugin, a base row, a malformed row, a plugin not installed: refused.
    expect((await rowDisable('owner', p, rowOf(p), { scope: 'space' })).json().code).toBe('row-disable-member-only');
    expect((await s.req('POST', '/api/market/disables', s.cookies.a!, { scope: 'member', packageName: p.name, rowId: rowOf(p) })).json().code).toBe('space-required');
    expect((await rowDisable('a', p, 'fx-not-a-row')).json().code).toBe('row-not-found');
    expect((await rowDisable('a', p, fakeBaseRows('personal')[0]!.id)).json().code).toBe('row-not-found');
    expect((await rowDisable('a', p, '../x')).statusCode).toBe(400);
    expect((await rowDisable('b', p, rowOf(p))).json().code).toBe('row-not-found');
    // Only the owner of the record can enable it again; the others see 404.
    expect((await s.req('DELETE', `/api/market/disables/${ok.json().id}`, s.cookies.b!)).statusCode).toBe(404);
    expect((await s.req('DELETE', `/api/market/disables/${ok.json().id}`, s.cookies.ta1!)).statusCode).toBe(404);
    expect((await s.req('DELETE', `/api/market/disables/${ok.json().id}`, s.cookies.a!)).statusCode).toBe(204);
    expect((await audits('market.row-enabled')).at(-1)).toMatchObject({ memberId: s.members.a, packageName: p.name, rowId: rowOf(p) });
    // The per-member cap.
    await s.owner.withOwner(async (tx) => {
      for (let i = 0; i < 200; i++) await tx.query('insert into plugin_row_disables (id, tenant_id, member_id, package_name, row_id) values ($1, $2, $3, $4, $5)', [randomUUID(), s.tenantId, s.members.b, '@mk/cap', `fx-cap-${i}`]);
    });
    const q = await publish();
    expect((await install('b', q)).statusCode).toBe(201);
    expect((await rowDisable('b', q, rowOf(q))).json().code).toBe('row-disable-limit');
    await s.owner.withOwner((tx) => tx.query("delete from plugin_row_disables where member_id = $1 and package_name = '@mk/cap'", [s.members.b]));
  });

  it('REQ-PLG-003 我的插件只列出本人的行停用', async () => {
    const p = await publish();
    expect((await install('owner', p, 'space')).statusCode).toBe(201);
    const r = await rowDisable('a', p, rowOf(p));
    expect(r.statusCode).toBe(201);
    expect((await mine('a')).disabledRows).toContainEqual({ id: r.json().id, packageName: p.name, rowId: rowOf(p), active: true });
    expect((await mine('b')).disabledRows.some((d) => d.id === r.json().id)).toBe(false);
    // The started instance's generation records the row as disabled.
    const session = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'qc_audit' });
    expect(session.statusCode, session.body).toBe(201);
    const inst = (await s.owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [session.json().id]))).rows[0]!.instance_id;
    const rec = (await s.owner.withOwner((tx) => tx.query<{ member_disabled_rows: string[] }>("select member_disabled_rows from profile_preparations where instance_id = $1 and outcome = 'ok' order by started_at desc limit 1", [inst]))).rows[0]!;
    expect(rec.member_disabled_rows).toContain(rowOf(p));
  });

  it('REQ-SES-010 立即重启应用自上次会话以来的插件变更（含行停用）', async () => {
    const p = await publish();
    expect((await install('owner', p)).statusCode).toBe(201);
    const session = await s.req('POST', '/api/sessions', s.cookies.owner!, { spaceId: s.spaceId, purpose: 'research' });
    expect(session.statusCode, session.body).toBe(201);
    const inst = (await s.owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [session.json().id]))).rows[0]!.instance_id;
    expect((await rowDisable('owner', p, rowOf(p))).statusCode).toBe(201);
    const restart = await s.req('POST', `/api/me/instances/${inst}/restart`, s.cookies.owner!);
    expect(restart.statusCode, restart.body).toBe(204);
    let rows: string[] = [];
    for (let i = 0; i < 60 && !rows.includes(rowOf(p)); i++) {
      await new Promise((r) => setTimeout(r, 500));
      rows = (await s.owner.withOwner((tx) => tx.query<{ member_disabled_rows: string[] }>("select member_disabled_rows from profile_preparations where instance_id = $1 and outcome = 'ok' order by started_at desc limit 1", [inst]))).rows[0]?.member_disabled_rows ?? [];
    }
    expect(rows).toContain(rowOf(p));
  });

  it('REQ-PLG-003 行停用读取失败即不启动实例', async () => {
    const p = await publish();
    expect((await install('b', p)).statusCode).toBe(201);
    // Make the row disables unreadable for the application role (owner connection, restored below).
    await s.owner.withOwner((tx) => tx.query('revoke select on plugin_row_disables from guling_app'));
    try {
      const r = await s.req('POST', '/api/sessions', s.cookies.b!, { spaceId: s.spaceId, purpose: 'research' });
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('plugin-set-unavailable');
    } finally {
      await s.owner.withOwner((tx) => tx.query('grant select on plugin_row_disables to guling_app'));
    }
  });
});

describe('影响预览（AC7）', () => {
  it('REQ-PLG-003 dryRun 与实际操作同授权、同影响且不写入', async () => {
    const p = await publish();
    const rows = async () => Number((await s.owner.withOwner((tx) => tx.query<{ n: string }>('select count(*) as n from plugin_installs where tenant_id = $1 and package_name = $2', [s.tenantId, p.name]))).rows[0]!.n);
    const created = await auditCount('market.install-created');
    const pre = await install('a', p, 'member', '?dryRun=true');
    expect(pre.statusCode, pre.body).toBe(200);
    expect(pre.json()).toEqual({ impact: expect.objectContaining({ executable: true, rebuildOnNextStart: false }), dryRun: true });
    expect(await rows()).toBe(0);
    expect(await auditCount('market.install-created')).toBe(created);
    // Same authorisation as the real call; only the literal true / false is accepted.
    expect((await install('a', p, 'tenant', '?dryRun=true')).statusCode).toBe(403);
    for (const bad of ['1', 'yes', 'TRUE']) expect((await install('a', p, 'member', `?dryRun=${bad}`)).statusCode, bad).toBe(400);
    const real = await install('a', p, 'member', '?dryRun=false');
    expect(real.statusCode).toBe(201);
    const id = real.json().installId as string;
    // Update, removal, disable and enable previews write nothing.
    const v2 = await publish(p.name, '1.0.1');
    const up = await s.req('PATCH', `/api/market/installs/${id}?dryRun=true`, s.cookies.a!, { versionId: v2.versionId });
    expect(up.json()).toMatchObject({ dryRun: true, impact: { rebuildOnNextStart: true } });
    expect((await s.owner.withOwner((tx) => tx.query<{ version_id: string }>('select version_id from plugin_installs where id = $1', [id]))).rows[0]!.version_id).toBe(p.versionId);
    const del = await s.req('DELETE', `/api/market/installs/${id}?dryRun=true`, s.cookies.a!);
    expect(del.json()).toMatchObject({ dryRun: true, impact: { executable: true, rebuildOnNextStart: true } });
    expect(await rows()).toBe(1);
    expect((await s.req('DELETE', `/api/market/installs/${id}?dryRun=true`, s.cookies.b!)).statusCode).toBe(404);
    const offPre = await s.req('POST', '/api/market/disables?dryRun=true', s.cookies.a!, { scope: 'member', packageName: p.name });
    expect(offPre.json()).toMatchObject({ dryRun: true });
    const rowPre = await rowDisable('a', p, rowOf(p), {}, '?dryRun=true');
    expect(rowPre.json()).toMatchObject({ dryRun: true, impact: { rebuildOnNextStart: true } });
    expect((await mine('a')).disabledRows.some((d) => d.packageName === p.name)).toBe(false);
    const off = await s.req('POST', '/api/market/disables', s.cookies.a!, { scope: 'member', packageName: p.name });
    const onPre = await s.req('DELETE', `/api/market/disables/${off.json().id}?dryRun=true`, s.cookies.a!);
    expect(onPre.json()).toMatchObject({ dryRun: true, impact: { rebuildOnNextStart: false } });
    expect((await mine('a')).disabled.some((d) => d.id === off.json().id)).toBe(true);
    // No session event was written for any preview (no instance touched): the install count is unchanged.
    expect(await rows()).toBe(2);
  });
});
