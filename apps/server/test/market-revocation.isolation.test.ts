// Spec 041 T011 (server isolation, real PostgreSQL, fake kernel in personal mode with stand-in hosts): withdraw and
// security revoke (AC18) — the revoke, its revocation list and its version audit in one transaction; instances located
// by hash from the preparation records; sessions interrupted with `plugin.revoked`; the sweep without a time window;
// the per-tenant audit never blocks stopping. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, marketStack, sha256, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('revoke');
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
async function publishTenant(name = `@mk/r-${uniq()}`): Promise<Published> {
  const entryId = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成撤回插件', description: '' })).json().entryId as string;
  const r = (await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(skillPlugin(name)))).json() as { versionId: string; sha256: string };
  await s.intakeAll();
  expect((await s.req('POST', `/api/admin/market/versions/${r.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: r.sha256 })).statusCode).toBe(204);
  return { entryId, versionId: r.versionId, sha: r.sha256, name };
}
async function publishPlatform(name = `@mk/rp-${uniq()}`, bytes = archiveOf(skillPlugin(name))): Promise<Published> {
  const imp = (await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: name, title: '平台合成插件', description: '' }))}`, s.cookies.p1!, bytes)).json() as { versionId: string; entryId: string; sha256: string };
  await s.intakeAll();
  expect((await s.req('POST', `/api/platform/market/versions/${imp.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: imp.sha256 })).statusCode).toBe(204);
  return { entryId: imp.entryId, versionId: imp.versionId, sha: imp.sha256, name };
}
const installMember = async (who: string, p: Published, source: 'tenant' | 'platform' = 'tenant') => {
  const r = await s.req('POST', '/api/market/installs', s.cookies[who]!, { scope: 'member', source, entryId: p.entryId, versionId: p.versionId });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().installId as string;
};
/** A session of `who` in the space; its personal instance is prepared with the member's effective set. */
async function session(who: string): Promise<{ sessionId: string; instanceId: string }> {
  const r = await s.req('POST', '/api/sessions', s.cookies[who]!, { spaceId: s.spaceId, purpose: 'clinical' });
  expect(r.statusCode, r.body).toBe(201);
  const sessionId = r.json().id as string;
  const row = (await s.owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [sessionId]))).rows[0]!;
  return { sessionId, instanceId: row.instance_id };
}
const instanceStatus = async (id: string) => (await s.owner.withOwner((tx) => tx.query<{ status: string }>('select status from kernel_instances where id = $1', [id]))).rows[0]?.status;
const sessionEvents = async (id: string) => (await s.owner.withOwner((tx) => tx.query<{ type: string }>('select type from session_events where session_id = $1 order by seq', [id]))).rows.map((r) => r.type);
const audits = async (tenantId: string, type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string; target: string }>('select payload, target from audit_events where tenant_id = $1 and type = $2', [tenantId, type]))).rows.map((r) => ({ ...JSON.parse(r.payload).after, target: r.target }));
const pkgsrcVisible = async (tenantId: string, sha: string) => (await s.owner.withOwner((tx) => tx.query<{ v: boolean }>('select market_archive_visible($1, $2) as v', [tenantId, Buffer.from(sha, 'hex')]))).rows[0]!.v;

describe('撤回与安全撤回（AC18）', () => {
  it('REQ-PLG-004 撤回的版本不可新装，已有安装照常生效', async () => {
    const p = await publishTenant();
    await installMember('a', p);
    await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成撤回', security: false });
    const again = await s.req('POST', '/api/market/installs', s.cookies.b!, { scope: 'member', source: 'tenant', entryId: p.entryId, versionId: p.versionId });
    expect(again.statusCode).toBe(409);
    const mine = (await s.req('GET', `/api/me/plugins?spaceId=${s.spaceId}`, s.cookies.a!)).json() as { plugins: { sha256: string; withdrawn: boolean }[] };
    expect(mine.plugins.find((x) => x.sha256 === p.sha)?.withdrawn).toBe(true);
    expect(await pkgsrcVisible(s.tenantId, p.sha)).toBe(true);
  });

  it('REQ-PLG-004 安全撤回在 5 分钟内停止包含该版本的实例并中断会话', async () => {
    const p = await publishTenant();
    await installMember('a', p);
    const { sessionId, instanceId } = await session('a');
    expect(await instanceStatus(instanceId)).toBe('ready');
    const w = await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成安全撤回', security: true });
    expect(w.statusCode, w.body).toBe(204);
    expect(['stopped', 'failed']).toContain(await instanceStatus(instanceId));
    const types = await sessionEvents(sessionId);
    expect(types).toContain('plugin.revoked');
    expect(types.indexOf('plugin.revoked')).toBeLessThan(types.lastIndexOf('session.interrupted'));
    expect((await audits(s.tenantId, 'market.revocation-applied')).some((a) => a.sha256 === p.sha && a.stoppedInstances === 1)).toBe(true);
    expect(await pkgsrcVisible(s.tenantId, p.sha)).toBe(false);
    // The tenant revoke escalates to the platform (hash only) and alerts.
    const reqs = (await s.req('GET', '/api/platform/market/revocation-requests', s.cookies.p1!)).json() as { sha256: string }[];
    expect(reqs.some((r) => r.sha256 === p.sha)).toBe(true);
  });

  it('REQ-PLG-004 安全撤回的状态、撤回清单与版本审计同事务，审计失败即不撤回', async () => {
    const p = await publishTenant();
    s.failAudit.add('market.version-withdrawn');
    try {
      const w = await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成', security: true });
      expect(w.statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      s.failAudit.delete('market.version-withdrawn');
    }
    const row = (await s.owner.withOwner((tx) => tx.query<{ state: string }>('select state from market_versions where id = $1', [p.versionId]))).rows[0]!;
    expect(row.state).toBe('published');
    expect((await s.owner.withOwner((tx) => tx.query('select 1 from tenant_revoked_archives where archive_sha256 = $1', [Buffer.from(p.sha, 'hex')]))).rowCount).toBe(0);
    expect(await pkgsrcVisible(s.tenantId, p.sha)).toBe(true);
  });

  it('REQ-PLG-004 按租户审计失败不影响停止实例与包源拒绝', async () => {
    const p = await publishTenant();
    await installMember('b', p);
    const { instanceId } = await session('b');
    s.failAudit.add('market.revocation-applied');
    try {
      expect((await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成', security: true })).statusCode).toBe(204);
    } finally {
      s.failAudit.delete('market.revocation-applied');
    }
    expect(['stopped', 'failed']).toContain(await instanceStatus(instanceId));
    expect(await pkgsrcVisible(s.tenantId, p.sha)).toBe(false);
    // Security review L7: the failed audit is retried by the next sweep.
    expect((await audits(s.tenantId, 'market.revocation-applied')).some((a) => a.sha256 === p.sha)).toBe(false);
    await s.deps.runtime.market!.sweep();
    expect((await audits(s.tenantId, 'market.revocation-applied')).some((a) => a.sha256 === p.sha)).toBe(true);
  });

  it('REQ-PLG-004 租户撤回只作用于本租户，同一杂凑的平台行在平台管理员处理前不受影响', async () => {
    // Tenant U holds the same archive in its own market; tenant T revokes its copy.
    const name = `@mk/same-${uniq()}`;
    const bytes = archiveOf(skillPlugin(name));
    const eT = (await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: name, title: '合成', description: '' })).json().entryId as string;
    const vT = (await s.upload(`/api/admin/market/entries/${eT}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, bytes)).json() as { versionId: string; sha256: string };
    const eU = (await s.req('POST', '/api/admin/market/entries', s.cookies.ua1!, { packageName: name, title: '合成', description: '' })).json().entryId as string;
    const vU = (await s.upload(`/api/admin/market/entries/${eU}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, bytes)).json() as { versionId: string; sha256: string };
    await s.pinFallbackReviewer(s.tenantU, vU.versionId, s.members.p1!);
    await s.intakeAll();
    await s.req('POST', `/api/admin/market/versions/${vT.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: vT.sha256 });
    await s.req('POST', `/api/platform/market/tenant-reviews/${vU.versionId}/decision`, s.cookies.p1!, { decision: 'approve', archiveSha256: vU.sha256 });
    expect((await s.req('POST', `/api/admin/market/versions/${vT.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成', security: true })).statusCode).toBe(204);
    expect(await pkgsrcVisible(s.tenantId, vT.sha256)).toBe(false);
    expect(await pkgsrcVisible(s.tenantU, vU.sha256)).toBe(true);
    // The platform admin resolves the request with a global revoke: now every row of the hash is out.
    const res = await s.req('POST', `/api/platform/market/revocation-requests/${vT.sha256}/resolve`, s.cookies.p1!, { action: 'revoke', reason: '合成平台撤回' });
    expect(res.statusCode, res.body).toBe(204);
    expect(await pkgsrcVisible(s.tenantU, vU.sha256)).toBe(false);
  });

  it('REQ-PLG-004 安全撤回平台版本后同一杂凑的租户市场版本同样不可用并通知维护者', async () => {
    const name = `@mk/pt-${uniq()}`;
    const bytes = archiveOf(skillPlugin(name));
    const eU = (await s.req('POST', '/api/admin/market/entries', s.cookies.ua1!, { packageName: name, title: '合成', description: '' })).json().entryId as string;
    const vU = (await s.upload(`/api/admin/market/entries/${eU}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, bytes)).json() as { versionId: string; sha256: string };
    await s.pinFallbackReviewer(s.tenantU, vU.versionId, s.members.p1!);
    await s.intakeAll();
    await s.req('POST', `/api/platform/market/tenant-reviews/${vU.versionId}/decision`, s.cookies.p1!, { decision: 'approve', archiveSha256: vU.sha256 });
    const p = await publishPlatform(name, bytes);
    expect(p.sha).toBe(vU.sha256);
    expect((await s.req('POST', `/api/platform/market/versions/${p.versionId}/withdraw`, s.cookies.p2!, { reason: '合成平台安全撤回', security: true })).statusCode).toBe(204);
    expect(await pkgsrcVisible(s.tenantU, vU.sha256)).toBe(false);
    const notices = await audits(s.tenantU, 'market.revoked-elsewhere');
    const mine = notices.find((n) => n.versionId === vU.versionId);
    expect(mine).toBeDefined();
    expect(Object.keys(mine!).toSorted()).toEqual(['target', 'versionId']);
    expect(JSON.stringify(notices)).not.toContain(p.versionId);
  });

  it('REQ-PLG-004 安全撤回按杂凑定位实例，准备后关闭开放的租户中的实例同样停止', async () => {
    const p = await publishPlatform();
    const open = (await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: p.entryId })).json() as { openingId: string };
    await installMember('owner', p, 'platform');
    const { instanceId } = await session('owner');
    expect(await instanceStatus(instanceId)).toBe('ready');
    // The opening is closed after the preparation: the instance still holds the archive.
    expect((await s.req('DELETE', `/api/admin/market/platform-openings/${open.openingId}`, s.cookies.ta1!)).statusCode).toBe(204);
    expect((await s.req('POST', `/api/platform/market/versions/${p.versionId}/withdraw`, s.cookies.p2!, { reason: '合成', security: true })).statusCode).toBe(204);
    expect(['stopped', 'failed']).toContain(await instanceStatus(instanceId));
  });

  it('REQ-PLG-004 撤回重扫覆盖所有未清空的撤回杂凑', async () => {
    const p = await publishTenant();
    // A revocation list row from long ago (no time window) and one instance still holding the hash: the sweep stops it
    // and clears the row only once nothing holds it.
    await installMember('b', p);
    const { instanceId } = await session('b');
    await s.owner.withOwner(async (tx) => {
      await tx.query("update market_versions set state = 'revoked', revoked_at = now() - interval '25 hours' where id = $1", [p.versionId]);
      await tx.query("insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by, revoked_at) values ($1, $2, $3, $4, now() - interval '25 hours')", [s.tenantId, Buffer.from(p.sha, 'hex'), p.versionId, s.members.ta1]);
    });
    expect(await instanceStatus(instanceId)).toBe('ready');
    await s.deps.runtime.market!.sweep();
    expect(['stopped', 'failed']).toContain(await instanceStatus(instanceId));
    await s.deps.runtime.market!.sweep();
    const cleared = (await s.owner.withOwner((tx) => tx.query<{ cleared_at: Date | null }>('select cleared_at from tenant_revoked_archives where archive_sha256 = $1', [Buffer.from(p.sha, 'hex')]))).rows[0]!;
    expect(cleared.cleared_at).not.toBeNull();
  });

  it('REQ-PLG-004 无法停止的实例告警并持续重试', async () => {
    // A kernel instance row the pool does not know (another process / an unreachable host): the sweep keeps it pending.
    const p = await publishTenant();
    await installMember('a', p);
    const { instanceId } = await session('a');
    await s.deps.runtime.pool.shutdown().catch(() => undefined);
    await s.owner.withOwner((tx) => tx.query("update kernel_instances set status = 'ready' where id = $1", [instanceId]));
    expect((await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成', security: true })).statusCode).toBe(204);
    await s.deps.runtime.market!.sweep();
    const row = (await s.owner.withOwner((tx) => tx.query<{ cleared_at: Date | null }>('select cleared_at from tenant_revoked_archives where archive_sha256 = $1', [Buffer.from(p.sha, 'hex')]))).rows[0]!;
    expect(row.cleared_at).toBeNull();
    await s.owner.withOwner((tx) => tx.query("update kernel_instances set status = 'stopped' where id = $1", [instanceId]));
  });
});
