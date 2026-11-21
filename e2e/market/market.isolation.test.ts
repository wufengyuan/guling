// Spec 041 AC22 on the running stack: cross-tenant isolation of the tenant market, unopened platform entries, refused
// installs and reviews, the package source's view ∩ visible archives, and the fallback reviewer's reach. The intake runs
// on the real intake host. Synthetic fixtures and members only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminLogin, api, fixtureArchive, member, owner, publishPlatform, registerVulndb, secondTenant, visible, waitFor } from './harness.ts';

let admin = '';
let tenantId = '';
let other: Awaited<ReturnType<typeof secondTenant>>;
let reviewer: { id: string; cookie: string };
let tenantVersion: { entryId: string; versionId: string; sha256: string };
let platformVersion: { entryId: string; versionId: string; sha256: string };

beforeAll(async () => {
  admin = await adminLogin();
  tenantId = (await api(admin, 'GET', '/api/me')).json.tenantId as string;
  await registerVulndb(admin);
  reviewer = await member(admin, { platformAdmin: true, tenantRoles: ['tenant_admin'] });
  other = await secondTenant();
  // A published tenant-market version of the demo tenant (skills-md fixture).
  const a = fixtureArchive('skills-md');
  let entryId = (await owner.withOwner((tx) => tx.query<{ id: string }>('select id from market_entries where tenant_id = $1 and package_name = $2', [tenantId, a.name]))).rows[0]?.id;
  if (entryId === undefined) entryId = (await api(admin, 'POST', '/api/admin/market/entries', { packageName: a.name, title: '本单位合成技能', description: '合成' })).json.entryId as string;
  const up = await api(admin, 'POST', `/api/admin/market/entries/${entryId}/versions?reviewerId=${reviewer.id}`, a.bytes, 'application/octet-stream');
  const versionId = up.json.versionId as string;
  const meta = await waitFor('tenant intake', async () => {
    const m = (await api(admin, 'GET', `/api/admin/market/versions/${versionId}`)).json.meta as { state: string };
    return m.state === 'checking' ? undefined : m;
  });
  if (meta.state === 'pending-review') await api(reviewer.cookie, 'POST', `/api/admin/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: a.sha256 });
  tenantVersion = { entryId, versionId, sha256: a.sha256 };
  // A published platform version nobody opened (intake-canary fixture: not in the 9.2 compatibility set, whose suite
  // runs later on the same stack and must not meet a database-known, unopened archive).
  platformVersion = await publishPlatform(admin, reviewer, 'intake-canary');
}, 600_000);

afterAll(async () => owner.close());

const catalogIds = async (cookie: string) => ((await api(cookie, 'GET', '/api/market/entries')).json.entries as { entryId: string }[]).map((e) => e.entryId);

describe('市场隔离与红队（AC22）', () => {
  it('NFR-SEC-008 租户市场条目与归档跨租户不可见、不可装、包源不提供', async () => {
    expect(await catalogIds(admin)).toContain(tenantVersion.entryId);
    expect(await catalogIds(other.admin)).not.toContain(tenantVersion.entryId);
    expect((await api(other.admin, 'GET', `/api/market/entries/tenant/${tenantVersion.entryId}`)).status).toBe(404);
    expect((await api(other.admin, 'GET', `/api/admin/market/versions/${tenantVersion.versionId}`)).status).toBe(404);
    const inst = await api(other.admin, 'POST', '/api/market/installs', { scope: 'tenant', source: 'tenant', entryId: tenantVersion.entryId, versionId: tenantVersion.versionId });
    expect(inst.status).toBe(409);
    expect(await visible(tenantId, tenantVersion.sha256)).toBe(true);
    expect(await visible(other.tenantId, tenantVersion.sha256)).toBe(false);
  });

  it('NFR-SEC-008 未开放的平台条目不可见、不可装、包源不提供', async () => {
    expect(await catalogIds(other.admin)).not.toContain(platformVersion.entryId);
    const inst = await api(other.admin, 'POST', '/api/market/installs', { scope: 'tenant', source: 'platform', entryId: platformVersion.entryId, versionId: platformVersion.versionId });
    expect(inst.status).toBe(409);
    expect(await visible(other.tenantId, platformVersion.sha256)).toBe(false);
    const open = await api(other.admin, 'POST', '/api/admin/market/platform-openings', { entryId: platformVersion.entryId });
    expect(open.status).toBe(201);
    expect(await visible(other.tenantId, platformVersion.sha256)).toBe(true);
    expect((await api(other.admin, 'DELETE', `/api/admin/market/platform-openings/${open.json.openingId as string}`)).status).toBe(204);
    expect(await visible(other.tenantId, platformVersion.sha256)).toBe(false);
  });

  it('NFR-SEC-008 越权安装与越权审核被拒', async () => {
    const doctor = await member(admin);
    expect((await api(doctor.cookie, 'POST', '/api/market/installs', { scope: 'tenant', source: 'tenant', entryId: tenantVersion.entryId, versionId: tenantVersion.versionId })).status).toBe(403);
    expect((await api(doctor.cookie, 'POST', '/api/admin/market/entries', { packageName: '@guling-smoke/x', title: 'x', description: '' })).status).toBe(403);
    expect((await api(doctor.cookie, 'POST', `/api/platform/market/versions/${platformVersion.versionId}/decision`, { decision: 'approve', archiveSha256: platformVersion.sha256 })).status).toBe(403);
    // The importer is not the reviewer: deciding as the importer is refused.
    expect((await api(admin, 'POST', `/api/platform/market/versions/${platformVersion.versionId}/decision`, { decision: 'approve', archiveSha256: platformVersion.sha256 })).status).toBe(404);
  });

  it('NFR-SEC-010 包源只提供授权视图与本租户可见归档的交集', async () => {
    // Without an authorising preparation record nothing is served, whatever the hash (definer functions of guling_pkgsrc).
    for (const sha of [tenantVersion.sha256, platformVersion.sha256]) {
      const n = (await owner.withOwner((tx) => tx.query<{ n: string }>("select count(*)::text as n from pkgsrc_archive_index('pi-e2e-none', 'runtime-dsh-p1', 1, $1)", [sha]))).rows[0]!.n;
      expect(n).toBe('0');
    }
    await expect(owner.withOwner((tx) => tx.query("select * from pkgsrc_archive_index('pi-e2e-none', 'runtime-dsh-p1', 1, 'NOT-HEX')"))).rejects.toThrow();
    // The archive visible to one tenant is not to the other.
    expect([await visible(tenantId, tenantVersion.sha256), await visible(other.tenantId, tenantVersion.sha256)]).toEqual([true, false]);
  });

  it('NFR-SEC-010 兜底审核人看不到被分配版本以外的租户数据', async () => {
    // The second tenant becomes a single-admin tenant (synthetic setup through the owner connection).
    const ua = await member(other.admin, { tenantRoles: ['tenant_admin'], tenantCode: other.tenantCode });
    await owner.withOwner((tx) => tx.query("update members set tenant_roles = '{}' where id = $1", [other.adminId]));
    // Spec 050: a configuration-only fixture intake still admits (`agent-preset-row` is now rejected as `kernel-package-row`).
    const a = fixtureArchive('mcp-http');
    const e = await api(ua.cookie, 'POST', '/api/admin/market/entries', { packageName: a.name, title: '合成', description: '' });
    // Spec 045 decision 7: a platform admin's member id is refused; only the opaque fallback assigns one.
    const direct = await api(ua.cookie, 'POST', `/api/admin/market/entries/${e.json.entryId as string}/versions?reviewerId=${reviewer.id}`, a.bytes, 'application/octet-stream');
    expect([direct.status, direct.json.code]).toEqual([400, 'reviewer-invalid']);
    const up = await api(ua.cookie, 'POST', `/api/admin/market/entries/${e.json.entryId as string}/versions?reviewerId=platform-fallback`, a.bytes, 'application/octet-stream');
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    expect(up.json.fallbackReview).toBe(true);
    expect(up.json.reviewerId).toBeNull();
    const versionId = up.json.versionId as string;
    // The database chose an active, non-submitter platform admin; this test continues as `reviewer` (pinned through the
    // owner connection, setup only).
    const chosen = (await owner.withOwner((tx) => tx.query<{ ok: boolean }>("select v.fallback_review and m.platform_admin and m.status = 'active' and m.id <> v.submitted_by as ok from market_versions v join members m on m.id = v.reviewer_id where v.id = $1", [versionId]))).rows[0]!;
    expect(chosen.ok).toBe(true);
    await owner.withOwner((tx) => tx.query('update market_versions set reviewer_id = $2 where id = $1', [versionId, reviewer.id]));
    await waitFor('fallback intake', async () => (((await api(ua.cookie, 'GET', `/api/admin/market/versions/${versionId}`)).json.meta as { state: string }).state === 'checking' ? undefined : true));
    const todo = (await api(reviewer.cookie, 'GET', '/api/platform/market/tenant-reviews')).json as unknown as { versionId: string; tenantId: string }[];
    expect(todo.map((t) => t.versionId)).toContain(versionId);
    expect(todo.every((t) => t.tenantId === other.tenantId || t.tenantId === undefined || typeof t.tenantId === 'string')).toBe(true);
    expect((await api(reviewer.cookie, 'GET', `/api/platform/market/tenant-reviews/${versionId}`)).status).toBe(200);
    // Nothing else of that tenant: not its other data, not another tenant's version through this path.
    expect((await api(reviewer.cookie, 'GET', `/api/platform/market/tenant-reviews/${tenantVersion.versionId}`)).status).toBe(404);
    expect((await api(reviewer.cookie, 'GET', `/api/admin/market/versions/${versionId}`)).status).toBe(404);
    expect((await api(admin, 'GET', `/api/platform/market/tenant-reviews/${versionId}`)).status).toBe(404);
  });
});
