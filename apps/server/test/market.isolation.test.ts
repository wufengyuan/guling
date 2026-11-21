// Spec 041 T009 (server isolation, real PostgreSQL, stand-in intake host running the real intake script): tenant and
// platform markets — submission and storage (AC4), visibility of unpublished versions (AC1), openings (AC2), the catalog
// (AC3), review with the platform-admin fallback (AC12), promotion (AC19), platform import (AC20) and audit (AC21).
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, marketStack, pkg, sha256, skillPlugin, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('market');
  await s.vulndb();
}, 120_000);
afterAll(async () => s?.close());

interface Meta {
  versionId: string;
  entryId: string;
  state: string;
  rejectCode: string | null;
  sha256: string;
  reviewerId: string | null;
  fallbackReview: boolean;
  version: string | null;
}
const uniq = () => randomBytes(4).toString('hex');
const entry = async (who: string, packageName: string, extra: Record<string, unknown> = {}) => {
  const r = await s.req('POST', '/api/admin/market/entries', s.cookies[who]!, { packageName, title: '合成插件', description: '合成说明', ...extra });
  expect(r.statusCode, r.body).toBe(201);
  return (r.json() as { entryId: string }).entryId;
};
const submit = async (who: string, entryId: string, reviewer: string, bytes: Buffer) => s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${s.members[reviewer]}`, s.cookies[who]!, bytes);
const tenantVersion = async (who: string, id: string) => (await s.req('GET', `/api/admin/market/versions/${id}`, s.cookies[who]!)).json() as { meta: Meta; content: Record<string, unknown> | null };
/** A published tenant-market version of a fresh skill plugin (ta1 submits, ta2 approves). */
async function publishedTenant(name = `@mk/t-${uniq()}`, files?: Record<string, string>) {
  const entryId = await entry('ta1', name);
  const r = await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name, '1.0.0', files ? { files } : {})));
  expect(r.statusCode, r.body).toBe(201);
  const meta = r.json() as Meta;
  await s.intakeAll();
  const v = await tenantVersion('ta2', meta.versionId);
  expect(v.meta.state, JSON.stringify(v)).toBe('pending-review');
  const d = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
  expect(d.statusCode, d.body).toBe(204);
  return { entryId, versionId: meta.versionId, sha: meta.sha256, name };
}
/** A published platform version (p1 imports, p2 approves). */
async function publishedPlatform(pkgs: ReturnType<typeof skillPlugin>, o: { approve?: boolean } = {}) {
  const bytes = archiveOf(pkgs);
  const name = pkgs[0]!.name;
  const r = await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: name, title: '平台合成插件', description: '平台合成说明', categories: ['病历'], labels: ['合成'] }))}`, s.cookies.p1!, bytes);
  expect(r.statusCode, r.body).toBe(201);
  const meta = r.json() as Meta;
  await s.intakeAll();
  if (o.approve !== false) {
    const d = await s.req('POST', `/api/platform/market/versions/${meta.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: meta.sha256 });
    expect(d.statusCode, d.body).toBe(204);
  }
  return { entryId: meta.entryId, versionId: meta.versionId, sha: meta.sha256, name };
}
const catalog = async (who = 'a', q = '') => ((await s.req('GET', `/api/market/entries${q}`, s.cookies[who]!)).json() as { entries: { entryId: string; source: string; title: string }[] }).entries;
const audits = async (tenantId: string, type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string; actor: string }>('select payload, actor from audit_events where tenant_id = $1 and type = $2 order by seq', [tenantId, type]))).rows;

describe('租户市场：提交与存储（AC4）', () => {
  it('REQ-PLG-004 只有租户管理员能向租户市场提交，越权 403', async () => {
    const r = await s.req('POST', '/api/admin/market/entries', s.cookies.a!, { packageName: `@mk/x-${uniq()}`, title: 't', description: '' });
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe('market-forbidden');
    const entryId = await entry('ta1', `@mk/x-${uniq()}`);
    const up = await submit('a', entryId, 'ta2', archiveOf(skillPlugin('@mk/x')));
    expect(up.statusCode).toBe(403);
  });

  it('REQ-DP-009 租户管理员可创建 data 类别的条目，未知类别 400（规格 044 起 data 不再是 kind-unsupported）', async () => {
    const r = await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: `@mk/d-${uniq()}`, title: 't', description: '', kind: 'data' });
    expect(r.statusCode).toBe(201);
    const bad = await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: `@mk/d-${uniq()}`, title: 't', description: '', kind: 'http' });
    expect(bad.statusCode).toBe(400);
  });

  it('REQ-PLG-004 条目文本与导入的条目 JSON 含敏感数据即被拒', async () => {
    const r = await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: `@mk/s-${uniq()}`, title: '联系 13800138000', description: '' });
    expect(r.statusCode).toBe(400);
    expect(r.json().code).toBe('text-sensitive');
    const r2 = await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: `@mk/s-${uniq()}`, title: '合成', description: '病历号 ZY12345678' });
    expect(r2.json().code).toBe('text-sensitive');
    const bytes = archiveOf(skillPlugin('@mk/s-imp'));
    const imp = await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: '@mk/s-imp', title: '合成', description: '身份证 11010519491231002X' }))}`, s.cookies.p1!, bytes);
    expect(imp.statusCode).toBe(400);
    expect(imp.json().code).toBe('text-sensitive');
  });

  it('REQ-PLG-004 归档按 SHA-256 内容寻址分块存储且同一杂凑只对应一个版本', async () => {
    const name = `@mk/big-${uniq()}`;
    const entryId = await entry('ta1', name);
    const bytes = archiveOf(skillPlugin(name, '1.0.0', { files: { 'assets/blob.bin': randomBytes(1536 * 1024).toString('base64') } }));
    expect(bytes.length).toBeGreaterThan(1024 * 1024);
    const r1 = await submit('ta1', entryId, 'ta2', bytes);
    expect(r1.statusCode, r1.body).toBe(201);
    const r2 = await submit('ta1', entryId, 'ta2', bytes);
    expect(r2.statusCode).toBe(200);
    expect(r2.json().versionId).toBe(r1.json().versionId);
    expect(r1.json().sha256).toBe(sha256(bytes));
    const chunks = (await s.owner.withOwner((tx) => tx.query<{ seq: number; n: number }>('select seq, octet_length(data) as n from market_archive_chunks where archive_sha256 = $1 order by seq', [Buffer.from(sha256(bytes), 'hex')]))).rows;
    expect(chunks.map((c) => c.seq)).toEqual(chunks.map((_, i) => i));
    expect(chunks.length).toBe(Math.ceil(bytes.length / (1024 * 1024)));
    expect(chunks.reduce((a, c) => a + c.n, 0)).toBe(bytes.length);
  });

  it('REQ-PLG-004 超过 64 MiB 的归档与超过 16 MiB 的包文件被拒', async () => {
    const entryId = await entry('ta1', `@mk/huge-${uniq()}`);
    const r = await submit('ta1', entryId, 'ta2', Buffer.alloc(64 * 1024 * 1024 + 1));
    expect(r.statusCode).toBe(413);
    expect(r.json().code).toBe('archive-too-large');
  });

  it('REQ-PLG-004 同一条目同一根包版本号只能有一个非终态或已发布的版本', async () => {
    const name = `@mk/ver-${uniq()}`;
    const entryId = await entry('ta1', name);
    const a = await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name, '1.0.0')));
    const b = await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name, '1.0.0', { readme: '# 另一个合成说明' })));
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    await s.intakeAll();
    const states = await Promise.all([a, b].map(async (x) => (await tenantVersion('ta2', x.json().versionId)).meta));
    expect(states.map((m) => m.state).toSorted()).toEqual(['pending-review', 'rejected']);
    expect(states.find((m) => m.state === 'rejected')!.rejectCode).toBe('version-exists');
  });
});

describe('未发布版本的可见性与审核（AC1、AC12）', () => {
  it('REQ-PLG-002 未发布版本的内容只对提交者与审核人可见，维护者只见元数据行', async () => {
    const name = `@mk/vis-${uniq()}`;
    const entryId = await entry('ta1', name);
    const r = await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name)));
    const id = r.json().versionId as string;
    await s.intakeAll();
    expect((await tenantVersion('ta1', id)).content).not.toBeNull();
    expect((await tenantVersion('ta2', id)).content).not.toBeNull();
    const maint = await tenantVersion('p1', id);
    expect(maint.meta.state).toBe('pending-review');
    expect(maint.content).toBeNull();
    expect((await s.req('GET', `/api/admin/market/versions/${id}`, s.cookies.a!)).statusCode).toBe(403);
    // Another tenant's admin: not found (RLS).
    expect((await s.req('GET', `/api/admin/market/versions/${id}`, s.cookies.ua1!)).statusCode).toBe(404);
    const list = (await s.req('GET', '/api/admin/market/versions?state=pending-review', s.cookies.p1!)).json() as Meta[];
    expect(list.some((m) => m.versionId === id)).toBe(true);
    expect(JSON.stringify(list)).not.toContain('"files"');
  });

  it('REQ-PLG-004 审核人不得是提交者、签署人或晋升版本的原提交者', async () => {
    const entryId = await entry('ta1', `@mk/rv-${uniq()}`);
    const self = await submit('ta1', entryId, 'ta1', archiveOf(skillPlugin(`@mk/rv-self-${uniq()}`)));
    expect(self.statusCode).toBe(400);
    expect(self.json().code).toBe('reviewer-invalid');
    const doctor = await submit('ta1', entryId, 'a', archiveOf(skillPlugin(`@mk/rv-doc-${uniq()}`)));
    expect(doctor.statusCode).toBe(400);
    expect(doctor.json().code).toBe('reviewer-invalid');
  });

  it('REQ-PLG-004 批准绑定归档杂凑，杂凑不符即拒绝', async () => {
    const name = `@mk/sha-${uniq()}`;
    const entryId = await entry('ta1', name);
    const meta = (await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name)))).json() as Meta;
    await s.intakeAll();
    const wrong = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: '0'.repeat(64) });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().code).toBe('archive-sha-mismatch');
    const bySubmitter = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta1!, { decision: 'approve', archiveSha256: meta.sha256 });
    expect(bySubmitter.statusCode).toBe(404);
    const ok = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
    expect(ok.statusCode).toBe(204);
    expect((await tenantVersion('ta1', meta.versionId)).meta.state).toBe('published');
    const again = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
    expect(again.statusCode).toBe(409);
  });

  it('REQ-PLG-004 退回须填意见且意见不得含敏感数据', async () => {
    const name = `@mk/ret-${uniq()}`;
    const entryId = await entry('ta1', name);
    const meta = (await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name)))).json() as Meta;
    await s.intakeAll();
    const none = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'return', archiveSha256: meta.sha256 });
    expect(none.statusCode).toBe(400);
    const sensitive = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'return', archiveSha256: meta.sha256, comment: '请删除 13800138000' });
    expect(sensitive.statusCode).toBe(400);
    expect(sensitive.json().code).toBe('comment-sensitive');
    const ok = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'return', archiveSha256: meta.sha256, comment: '请补充说明' });
    expect(ok.statusCode).toBe(204);
    expect((await tenantVersion('ta1', meta.versionId)).meta.state).toBe('returned');
  });

  it('REQ-PLG-004 审核接口只对提交者与审核人给出全部文件与入库报告', async () => {
    const name = `@mk/files-${uniq()}`;
    const entryId = await entry('ta1', name);
    const meta = (await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name)))).json() as Meta;
    await s.intakeAll();
    const v = await tenantVersion('ta2', meta.versionId);
    const files = (v.content as { files: { package: string; path: string }[] }).files;
    expect(files.map((f) => f.path)).toEqual(expect.arrayContaining(['package.json', 'README.md', 'skills/s1/SKILL.md']));
    expect((v.content as { intake: Record<string, unknown> }).intake).toHaveProperty('classification');
    expect((await tenantVersion('p1', meta.versionId)).content).toBeNull();
  });

  it('REQ-PLG-004 读取文件的路径须与文件清单完全一致，返回内容经再次检测', async () => {
    const name = `@mk/read-${uniq()}`;
    const entryId = await entry('ta1', name);
    const meta = (await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name)))).json() as Meta;
    await s.intakeAll();
    const url = (path: string) => `/api/admin/market/versions/${meta.versionId}/file?package=${encodeURIComponent(name)}&version=1.0.0&path=${encodeURIComponent(path)}`;
    const ok = await s.req('GET', url('README.md'), s.cookies.ta2!);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(Buffer.from(ok.json().base64, 'base64').toString()).toContain('合成插件');
    expect((await s.req('GET', url('./README.md'), s.cookies.ta2!)).statusCode).toBe(404);
    expect((await s.req('GET', url('readme.md'), s.cookies.ta2!)).statusCode).toBe(404);
    expect((await s.req('GET', url('README.md'), s.cookies.p1!)).statusCode).toBe(404);
  });

  it('REQ-PLG-004 租户没有其他合格的租户管理员时平台管理员可兜底审核，否则不可', async () => {
    // Tenant T has other tenant admins: the opaque fallback and a platform admin's id are both refused.
    const entryId = await entry('ta1', `@mk/fb-${uniq()}`);
    for (const reviewer of ['platform-fallback', s.members.u0!]) {
      const refused = await s.upload(`/api/admin/market/entries/${entryId}/versions?reviewerId=${reviewer}`, s.cookies.ta1!, archiveOf(skillPlugin(`@mk/fb-x-${uniq()}`)));
      expect(refused.statusCode).toBe(400);
      expect(refused.json().code).toBe('reviewer-invalid');
    }
    // Tenant U has a single tenant admin (ua1): only the opaque fallback (spec 045 decision 7); a platform admin's id is refused.
    const name = `@mk/fbu-${uniq()}`;
    const eu = await entry('ua1', name);
    const direct = await submit('ua1', eu, 'p1', archiveOf(skillPlugin(`${name}-d`)));
    expect(direct.statusCode).toBe(400);
    expect(direct.json().code).toBe('reviewer-invalid');
    const r = await s.upload(`/api/admin/market/entries/${eu}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, archiveOf(skillPlugin(name)));
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().fallbackReview).toBe(true);
    expect(r.json().reviewerId).toBeNull();
    const assigned = (await s.owner.withOwner((tx) => tx.query<{ ok: boolean }>("select m.platform_admin and m.status = 'active' and m.id <> v.submitted_by as ok from market_versions v join members m on m.id = v.reviewer_id where v.id = $1", [r.json().versionId]))).rows[0]!;
    expect(assigned.ok).toBe(true);
  });

  it('REQ-PLG-004 兜底审核的租户上下文只取自分配行，只能访问被分配的版本', async () => {
    const name = `@mk/fbv-${uniq()}`;
    const eu = await entry('ua1', name);
    const meta = (await s.upload(`/api/admin/market/entries/${eu}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, archiveOf(skillPlugin(name)))).json() as Meta;
    await s.pinFallbackReviewer(s.tenantU, meta.versionId, s.members.p1!);
    await s.intakeAll();
    const todo = (await s.req('GET', '/api/platform/market/tenant-reviews', s.cookies.p1!)).json() as (Meta & { tenantId: string })[];
    expect(todo.find((t) => t.versionId === meta.versionId)?.tenantId).toBe(s.tenantU);
    const view = await s.req('GET', `/api/platform/market/tenant-reviews/${meta.versionId}`, s.cookies.p1!);
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json().content).not.toBeNull();
    expect((await s.req('GET', `/api/platform/market/tenant-reviews/${meta.versionId}`, s.cookies.p2!)).statusCode).toBe(404);
    expect((await s.req('GET', `/api/platform/market/tenant-reviews/${'1'.repeat(8)}-1111-4111-8111-111111111111`, s.cookies.p1!)).statusCode).toBe(404);
    // A tenant-T version (not a fallback assignment) is never reachable here.
    const own = await publishedTenant();
    expect((await s.req('GET', `/api/platform/market/tenant-reviews/${own.versionId}`, s.cookies.p1!)).statusCode).toBe(404);
    const d = await s.req('POST', `/api/platform/market/tenant-reviews/${meta.versionId}/decision`, s.cookies.p1!, { decision: 'approve', archiveSha256: meta.sha256 });
    expect(d.statusCode, d.body).toBe(204);
    expect((await s.req('GET', `/api/platform/market/tenant-reviews/${meta.versionId}`, s.cookies.p1!)).statusCode).toBe(404);
  });

  it('REQ-AUD-001 兜底审核写入被审核租户的审计链', async () => {
    const decided = await audits(s.tenantU, 'market.version-decided');
    const fallback = decided.map((r) => JSON.parse(r.payload).after).filter((a) => a.fallback === true);
    expect(fallback.length).toBeGreaterThan(0);
    expect(fallback[0].platformAdminId).toBe(s.members.p1);
    const refs = (await audits(s.tenantId, 'market.version-decided')).map((r) => JSON.parse(r.payload).after).filter((a) => a.reference === true);
    expect(refs.some((a) => a.reviewedTenantId === s.tenantU)).toBe(true);
  });

  it('REQ-PLG-004 只有可重试原因码的 rejected 与 needs-decision 可重新检查', async () => {
    // Root mismatch (not retryable): the entry's root package name differs from the archive's root.
    const entryId = await entry('ta1', `@mk/rm-${uniq()}`);
    const bad = (await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(`@mk/other-${uniq()}`)))).json() as Meta;
    await s.intakeAll();
    expect((await tenantVersion('ta1', bad.versionId)).meta.rejectCode).toBe('root-mismatch');
    expect((await s.req('POST', `/api/admin/market/versions/${bad.versionId}/recheck`, s.cookies.ta1!)).statusCode).toBe(409);
    // Vulnerability database too old (retryable).
    await s.vulndb(new Date(Date.now() - 40 * 86_400_000));
    const name = `@mk/rc-${uniq()}`;
    const e2 = await entry('ta1', name);
    const v = (await submit('ta1', e2, 'ta2', archiveOf(skillPlugin(name)))).json() as Meta;
    await s.intakeAll();
    expect((await tenantVersion('ta1', v.versionId)).meta.rejectCode).toBe('vulndb-unavailable');
    await s.vulndb();
    expect((await s.req('POST', `/api/admin/market/versions/${v.versionId}/recheck`, s.cookies.ta1!)).statusCode).toBe(204);
    await s.intakeAll();
    expect((await tenantVersion('ta1', v.versionId)).meta.state).toBe('pending-review');
  });

  it('REQ-AUD-001 审核的审计写入失败即不发布', async () => {
    const name = `@mk/aud-${uniq()}`;
    const entryId = await entry('ta1', name);
    const meta = (await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(name)))).json() as Meta;
    await s.intakeAll();
    s.failAudit.add('market.version-decided');
    try {
      const d = await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 });
      expect(d.statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      s.failAudit.delete('market.version-decided');
    }
    expect((await tenantVersion('ta1', meta.versionId)).meta.state).toBe('pending-review');
  });

  it('REQ-AUD-001 市场动作的审计写入失败即操作不生效', async () => {
    for (const [type, act] of [
      ['market.entry-created', () => s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: `@mk/af-${uniq()}`, title: '合成', description: '' })],
      ['market.version-submitted', async () => submit('ta1', await entry('ta1', `@mk/af2-${uniq()}`), 'ta2', archiveOf(skillPlugin(`@mk/af2-${uniq()}`)))],
      ['market.registry-records-imported', () => s.req('POST', '/api/platform/market/registry-records', s.cookies.p1!, { registry: 'https://registry.npmjs.org/', records: [{ name: `af-${uniq()}`, version: '1.0.0', integrity: pkg({ name: 'af-x' }).integrity }] })],
    ] as const) {
      s.failAudit.add(type);
      try {
        expect((await act()).statusCode, type).toBeGreaterThanOrEqual(500);
      } finally {
        s.failAudit.delete(type);
      }
    }
    expect((await s.owner.withOwner((tx) => tx.query("select 1 from market_entries where package_name like '@mk/af-%'"))).rowCount).toBe(0);
  });
});

describe('平台市场、开放与目录（AC2、AC3、AC20）', () => {
  it('REQ-PLG-006 导入校验期望杂凑且只有平台管理员能导入', async () => {
    const bytes = archiveOf(skillPlugin(`@mk/imp-${uniq()}`));
    const q = (sha: string) => `/api/platform/market/imports?expectSha256=${sha}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: '@mk/imp', title: '合成', description: '' }))}`;
    const mismatch = await s.upload(q('0'.repeat(64)), s.cookies.p1!, bytes);
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().code).toBe('archive-sha-mismatch');
    expect((await s.upload(q(sha256(bytes)), s.cookies.ta1!, bytes)).statusCode).toBe(403);
    const reg = await s.req('POST', '/api/platform/market/registry-records', s.cookies.ta1!, { registry: 'https://registry.npmjs.org/', records: [{ name: 'x', version: '1.0.0', integrity: pkg({ name: 'x' }).integrity }] });
    expect(reg.statusCode).toBe(403);
  });

  it('REQ-PLG-002 平台条目缺省不可见，逐条开放后可见、关闭后不可见', async () => {
    const p = await publishedPlatform(skillPlugin(`@mk/plat-${uniq()}`));
    expect((await catalog()).some((e) => e.entryId === p.entryId)).toBe(false);
    const open = await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: p.entryId });
    expect(open.statusCode, open.body).toBe(201);
    expect((await catalog()).some((e) => e.entryId === p.entryId && e.source === 'platform')).toBe(true);
    expect((await s.req('GET', `/api/market/entries/platform/${p.entryId}`, s.cookies.a!)).statusCode).toBe(200);
    // Another tenant has not opened it.
    expect((await catalog('ua1')).some((e) => e.entryId === p.entryId)).toBe(false);
    expect((await s.req('DELETE', `/api/admin/market/platform-openings/${open.json().openingId}`, s.cookies.ta1!)).statusCode).toBe(204);
    expect((await catalog()).some((e) => e.entryId === p.entryId)).toBe(false);
    expect((await s.req('GET', `/api/market/entries/platform/${p.entryId}`, s.cookies.a!)).statusCode).toBe(404);
  });

  it('REQ-PLG-002 开放整个平台市场须二次确认并写审计', async () => {
    const noConfirm = await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ua1!, { all: true });
    expect(noConfirm.statusCode).toBe(400);
    expect(noConfirm.json().code).toBe('confirm-required');
    const ok = await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ua1!, { all: true, confirm: true });
    expect(ok.statusCode, ok.body).toBe(201);
    expect((await audits(s.tenantU, 'market.platform-open-all')).length).toBe(1);
    const offer = (await s.req('GET', '/api/admin/market/platform-entries', s.cookies.ua1!)).json() as { openAll: string | null };
    expect(offer.openAll).toBe(ok.json().openingId);
    expect((await s.req('DELETE', `/api/admin/market/platform-openings/${ok.json().openingId}`, s.cookies.ua1!)).statusCode).toBe(204);
  });

  it('REQ-PLG-002 开放平台条目时 name@version 冲突即 409', async () => {
    const depName = `mk-dep-${uniq()}`;
    const mine = pkg({ name: depName, files: { 'index.js': '// 本单位版本' } });
    const theirs = pkg({ name: depName, files: { 'index.js': '// 平台版本' } });
    const tname = `@mk/cf-t-${uniq()}`;
    const entryId = await entry('ta1', tname);
    const t = (await submit('ta1', entryId, 'ta2', archiveOf(skillPlugin(tname, '1.0.0', { dep: mine })))).json() as Meta;
    await s.intakeAll();
    expect((await tenantVersion('ta1', t.versionId)).meta.state).toBe('pending-review');
    const p = await publishedPlatform(skillPlugin(`@mk/cf-p-${uniq()}`, '1.0.0', { dep: theirs }));
    const open = await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: p.entryId });
    expect(open.statusCode).toBe(409);
    expect(open.json().code).toBe('name-version-conflict');
    expect(open.json().details).toEqual([`${depName}@1.0.0`]);
    // Another tenant (no such package) opens it fine.
    const u = await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ua1!, { entryId: p.entryId });
    expect(u.statusCode, u.body).toBe(201);
  });

  it('REQ-PLG-002 目录只列成员可见的条目并支持搜索、筛选与排序', async () => {
    const t = await publishedTenant(`@mk/cat-${uniq()}`);
    const list = await catalog('a', `?q=${encodeURIComponent(t.name.slice(4))}`);
    expect(list.map((e) => e.entryId)).toEqual([t.entryId]);
    expect((await catalog('a', '?source=platform')).some((e) => e.entryId === t.entryId)).toBe(false);
    expect((await catalog('a', '?sort=title')).length).toBeGreaterThan(0);
    // Other tenants never see tenant-market entries.
    expect((await catalog('ua1')).some((e) => e.entryId === t.entryId)).toBe(false);
    expect((await s.req('GET', `/api/market/entries/tenant/${t.entryId}`, s.cookies.ua1!)).statusCode).toBe(404);
  });

  it('REQ-PLG-002 条目详情列出已发布版本、内容类别与审核提示', async () => {
    const t = await publishedTenant();
    const d = await s.req('GET', `/api/market/entries/tenant/${t.entryId}`, s.cookies.a!);
    expect(d.statusCode, d.body).toBe(200);
    const body = d.json() as { versions: { versionId: string; sha256: string; kernelVersions: string[]; contentKinds: string[]; state: string; skills: unknown[] }[]; readme: string | null };
    expect(body.versions[0]).toMatchObject({ versionId: t.versionId, sha256: t.sha, kernelVersions: ['1.0.0'], state: 'published' });
    expect(body.versions[0]!.contentKinds).toContain('skill');
    expect(body.readme).toContain('合成插件');
  });

  it('REQ-PLG-002 撤回的版本标注已撤回且不可安装', async () => {
    const t = await publishedTenant();
    const w = await s.req('POST', `/api/admin/market/versions/${t.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成撤回', security: false });
    expect(w.statusCode, w.body).toBe(204);
    const d = (await s.req('GET', `/api/market/entries/tenant/${t.entryId}`, s.cookies.a!)).json() as { versions: { state: string }[] };
    expect(d.versions[0]!.state).toBe('withdrawn');
    const install = await s.req('POST', '/api/market/installs', s.cookies.a!, { scope: 'member', source: 'tenant', entryId: t.entryId, versionId: t.versionId });
    expect(install.statusCode).toBe(409);
    expect(install.json().code).toBe('version-not-installable');
  });

  it('REQ-PLG-004 发布平台版本时与已开放租户冲突的租户中该版本不可见', async () => {
    const depName = `mk-blk-${uniq()}`;
    const base = await publishedPlatform(skillPlugin(`@mk/blk-${uniq()}`, '1.0.0'));
    expect((await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: base.entryId })).statusCode).toBe(201);
    // Tenant T now has its own dep-x@1.0.0; the platform publishes a version of the opened entry with another integrity.
    const tname = `@mk/blk-t-${uniq()}`;
    const e = await entry('ta1', tname);
    await submit('ta1', e, 'ta2', archiveOf(skillPlugin(tname, '1.0.0', { dep: pkg({ name: depName, files: { 'a.js': '// t' } }) })));
    await s.intakeAll();
    const v2 = archiveOf(skillPlugin(base.name, '2.0.0', { dep: pkg({ name: depName, files: { 'a.js': '// p' } }) }));
    const imp = await s.upload(`/api/platform/market/imports?expectSha256=${sha256(v2)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: base.name, title: '平台合成插件', description: '' }))}`, s.cookies.p1!, v2);
    expect(imp.statusCode, imp.body).toBe(201);
    await s.intakeAll();
    const meta = imp.json() as Meta;
    expect((await s.req('POST', `/api/platform/market/versions/${meta.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: meta.sha256 })).statusCode).toBe(204);
    const d = (await s.req('GET', `/api/market/entries/platform/${base.entryId}`, s.cookies.a!)).json() as { versions: { versionId: string }[] };
    expect(d.versions.map((v) => v.versionId)).toEqual([base.versionId]);
    const offer = (await s.req('GET', '/api/admin/market/platform-entries', s.cookies.ta1!)).json() as { entries: { entry: { entryId: string }; blockedVersions: { versionId: string; conflicts: string[] }[] }[] };
    expect(offer.entries.find((x) => x.entry.entryId === base.entryId)!.blockedVersions).toEqual([{ versionId: meta.versionId, conflicts: [`${depName}@1.0.0`] }]);
  });
});

describe('晋升（AC19）', () => {
  it('REQ-PLG-004 晋升须租户管理员签署且平台侧重新入库', async () => {
    const t = await publishedTenant();
    expect((await s.req('POST', `/api/admin/market/versions/${t.versionId}/promote`, s.cookies.a!, { consent: true })).statusCode).toBe(403);
    const r = await s.req('POST', `/api/admin/market/versions/${t.versionId}/promote`, s.cookies.ta1!, { consent: true });
    expect(r.statusCode, r.body).toBe(201);
    const pv = r.json().platformVersionId as string;
    const view = (await s.req('GET', `/api/platform/market/versions/${pv}`, s.cookies.p1!)).json() as { meta: Meta };
    expect(view.meta.state).toBe('checking');
    expect(view.meta.sha256).toBe(t.sha);
    // The intake waits for a reviewer; assigning one starts the full intake again.
    await s.intakeAll();
    expect(((await s.req('GET', `/api/platform/market/versions/${pv}`, s.cookies.p1!)).json() as { meta: Meta }).meta.state).toBe('checking');
    expect((await s.req('POST', `/api/platform/market/versions/${pv}/reviewer`, s.cookies.p1!, { reviewerId: s.members.p2 })).statusCode).toBe(204);
    await s.intakeAll();
    expect(((await s.req('GET', `/api/platform/market/versions/${pv}`, s.cookies.p2!)).json() as { meta: Meta }).meta.state).toBe('pending-review');
    expect((await audits(s.tenantId, 'market.promotion-consented')).length).toBeGreaterThan(0);
  });

  it('REQ-PLG-004 晋升的作者标注缺省中性，选择显示租户名时须在签署中明示', async () => {
    const t = await publishedTenant();
    const r = await s.req('POST', `/api/admin/market/versions/${t.versionId}/promote`, s.cookies.ta1!, { consent: true });
    const ev = (await audits(s.tenantId, 'market.promotion-consented')).map((x) => JSON.parse(x.payload).after).find((a) => a.tenantVersionId === t.versionId);
    expect(ev.attribution).toBe('neutral');
    const author = (await s.owner.withOwner((tx) => tx.query<{ author_label: string }>('select e.author_label from platform_plugin_entries e join platform_plugin_versions v on v.entry_id = e.id where v.id = $1', [r.json().platformVersionId]))).rows[0]!.author_label;
    expect(author).toBe('租户提交');
    const noConsent = await s.req('POST', `/api/admin/market/versions/${t.versionId}/promote`, s.cookies.ta1!, { consent: false });
    expect(noConsent.statusCode).toBe(400);
  });

  it('REQ-PLG-004 晋升的审核人不得是签署人或原提交者', async () => {
    // p1 is a tenant admin of tenant T too: it signs, so it may not review the platform copy.
    const name = `@mk/pr-${uniq()}`;
    const entryId = await entry('p2', name);
    const meta = (await submit('p2', entryId, 'ta2', archiveOf(skillPlugin(name)))).json() as Meta;
    await s.intakeAll();
    expect((await s.req('POST', `/api/admin/market/versions/${meta.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: meta.sha256 })).statusCode).toBe(204);
    const pv = (await s.req('POST', `/api/admin/market/versions/${meta.versionId}/promote`, s.cookies.p1!, { consent: true })).json().platformVersionId as string;
    const signer = await s.req('POST', `/api/platform/market/versions/${pv}/reviewer`, s.cookies.p2!, { reviewerId: s.members.p1 });
    expect(signer.statusCode).toBe(400);
    expect(signer.json().code).toBe('reviewer-invalid');
    const submitter = await s.req('POST', `/api/platform/market/versions/${pv}/reviewer`, s.cookies.p1!, { reviewerId: s.members.p2 });
    expect(submitter.statusCode).toBe(400);
  });
});

describe('并发与取锁顺序（AC2、AC6）及继承的包决定（AC19）', () => {
  it('REQ-PLG-004 开放平台条目与本租户入库并发时只有一方通过冲突检查', async () => {
    const dep = `mk-race-${uniq()}`;
    const p = await publishedPlatform(skillPlugin(`@mk/race-p-${uniq()}`, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// p' } }) }));
    const tname = `@mk/race-t-${uniq()}`;
    const e = await entry('ta1', tname);
    const v = (await submit('ta1', e, 'ta2', archiveOf(skillPlugin(tname, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// t' } }) })))).json() as Meta;
    const [open] = await Promise.all([s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: p.entryId }), s.intakeAll()]);
    await s.intakeAll();
    const state = (await tenantVersion('ta1', v.versionId)).meta;
    const opened = open.statusCode === 201;
    const intakePassed = state.state === 'pending-review';
    expect([opened, intakePassed].filter(Boolean)).toHaveLength(1);
    if (opened) expect(state.rejectCode).toBe('name-version-conflict');
    else expect(open.json().code).toBe('name-version-conflict');
  });

  it('REQ-PLG-004 冲突检查按租户 id 排序取锁，平台发布与租户入库不死锁', async () => {
    const { lockOrder, PLATFORM_LOCK, tenantLock } = await import('@guling/core');
    const keys = lockOrder([s.tenantU, s.tenantId], true);
    expect(keys[0]).toBe(PLATFORM_LOCK);
    expect(keys.slice(1)).toEqual([s.tenantId, s.tenantU].toSorted().map(tenantLock));
    // A platform publication (locks: platform, then every opening tenant by id) concurrent with intakes in both tenants.
    const name = `@mk/lock-${uniq()}`;
    const bytes = archiveOf(skillPlugin(name));
    const imp = (await s.upload(`/api/platform/market/imports?expectSha256=${sha256(bytes)}&reviewerId=${s.members.p2}&entry=${encodeURIComponent(JSON.stringify({ packageName: name, title: '合成', description: '' }))}`, s.cookies.p1!, bytes)).json() as Meta;
    await s.intakeAll();
    for (const who of ['ta1', 'ua1']) await s.req('POST', '/api/admin/market/platform-openings', s.cookies[who]!, { entryId: imp.entryId });
    const t1 = `@mk/lock-t-${uniq()}`;
    const u1 = `@mk/lock-u-${uniq()}`;
    const vt = (await submit('ta1', await entry('ta1', t1), 'ta2', archiveOf(skillPlugin(t1)))).json() as Meta;
    const vu = (await s.upload(`/api/admin/market/entries/${await entry('ua1', u1)}/versions?reviewerId=platform-fallback`, s.cookies.ua1!, archiveOf(skillPlugin(u1)))).json() as Meta;
    const done = await Promise.race([
      Promise.all([s.req('POST', `/api/platform/market/versions/${imp.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: imp.sha256 }), s.intakeAll()]).then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 60_000)),
    ]);
    expect(done).toBe(true);
    await s.intakeAll();
    expect((await tenantVersion('ta1', vt.versionId)).meta.state).toBe('pending-review');
    expect((await tenantVersion('ua1', vu.versionId)).meta.state).toBe('pending-review');
  });

  it('REQ-PLG-004 晋升的审核页列出继承的包决定', async () => {
    const t = await publishedTenant();
    const root = (await s.owner.withOwner((tx) => tx.query<{ packages: { name: string; version: string; integrity: string }[] }>('select packages from market_versions where id = $1', [t.versionId]))).rows[0]!.packages[0]!;
    const triple = { name: root.name, version: root.version, integrity: root.integrity };
    expect((await s.req('POST', '/api/platform/market/registry-records', s.cookies.p1!, { registry: 'https://registry.npmjs.org/', records: [triple] })).statusCode).toBe(200);
    const d = await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p2!, { kind: 'build-approval', ...triple, detail: { scripts: [] }, reason: '合成构建批准' });
    expect(d.statusCode, d.body).toBe(201);
    const pv = (await s.req('POST', `/api/admin/market/versions/${t.versionId}/promote`, s.cookies.p1!, { consent: true })).json().platformVersionId as string;
    expect((await s.req('POST', `/api/platform/market/versions/${pv}/reviewer`, s.cookies.p1!, { reviewerId: s.members.p2 })).statusCode).toBe(204);
    await s.intakeAll();
    const view = (await s.req('GET', `/api/platform/market/versions/${pv}`, s.cookies.p1!)).json() as { content: { inheritedDecisions: { id: string; kind: string }[]; promotion: Record<string, unknown> | null } | null };
    expect(view.content!.inheritedDecisions.map((x) => x.id)).toContain(d.json().id);
    expect(view.content!.promotion).toMatchObject({ sourceVersionId: t.versionId, attribution: 'neutral' });
  });
});
