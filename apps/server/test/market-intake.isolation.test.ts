// Spec 041 T009 (server isolation): the intake worker against the real PostgreSQL with a stand-in intake host that runs
// the real intake script — report validation and host recycling (AC5), conflicts (AC6), sensitive data and exemptions
// (AC7), vulnerabilities (AC8), display re-checks (AC9), kernel compatibility (AC11) and identifier formats (AC25).
// Synthetic data only: a synthetic mobile number, ID number (correct check digit) and registered-format record number.
import { createHash, randomBytes } from 'node:crypto';
import { identifierFormatsDigest } from '@guling/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, FORMATS, marketStack, pkg, skillPlugin, type BuiltPkg, type MarketStack } from './market-stack.ts';

const PHONE = '13800138000';
const ID = '11010519491231002X';
const MRN = 'ZY12345678';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('intake');
  await s.vulndb();
}, 120_000);
afterAll(async () => s?.close());

interface Meta {
  versionId: string;
  entryId: string;
  state: string;
  rejectCode: string | null;
  sha256: string;
}
const uniq = () => randomBytes(4).toString('hex');
async function submit(pkgs: BuiltPkg[], o: { entryName?: string; who?: string; reviewer?: string } = {}): Promise<Meta> {
  const who = o.who ?? 'ta1';
  const e = await s.req('POST', '/api/admin/market/entries', s.cookies[who]!, { packageName: o.entryName ?? pkgs[0]!.name, title: '合成插件', description: '合成说明' });
  expect(e.statusCode, e.body).toBe(201);
  // Spec 045 decision 7: the fallback reviewer is chosen through the opaque `platform-fallback`, never by member id.
  const reviewer = o.reviewer === 'fallback' ? 'platform-fallback' : s.members[o.reviewer ?? 'ta2'];
  const r = await s.upload(`/api/admin/market/entries/${e.json().entryId}/versions?reviewerId=${reviewer}`, s.cookies[who]!, archiveOf(pkgs));
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as Meta;
}
const view = async (id: string, who = 'ta1') => (await s.req('GET', `/api/admin/market/versions/${id}`, s.cookies[who]!)).json() as { meta: Meta; content: { intake: Record<string, unknown> } | null };
const registry = async (...pkgs: BuiltPkg[]) => {
  const r = await s.req('POST', '/api/platform/market/registry-records', s.cookies.p1!, { registry: 'https://registry.npmjs.org/', records: pkgs.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity })) });
  expect(r.statusCode, r.body).toBe(200);
};
const requests = async () => (await s.req('GET', '/api/platform/market/package-requests', s.cookies.p1!)).json() as { kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; detailSha256: string }[];

describe('入库报告与宿主回收（AC5、AC9）', () => {
  it('REQ-PLG-004 入库报告不符合模式即拒绝', async () => {
    const name = `@mk/inv-${uniq()}`;
    s.intake.scanOverride.set(name, (r) => ({ ...r, extra: 'x' }));
    const v = await submit(skillPlugin(name));
    await s.intakeAll();
    expect((await view(v.versionId)).meta).toMatchObject({ state: 'rejected', rejectCode: 'intake-report-invalid' });
    await new Promise((r) => setTimeout(r, 300));
    expect(s.intake.calls).toContain('recycle intake-test-1');
  });

  it('REQ-PLG-004 server 对沙箱返回的展示资源再次校验', async () => {
    const name = `@mk/disp-${uniq()}`;
    s.intake.scanOverride.set(name, (r) => ({ ...r, display: { readme: '<script>alert(1)</script>', icon: null } }));
    const v = await submit(skillPlugin(name));
    await s.intakeAll();
    expect((await view(v.versionId)).meta.rejectCode).toBe('intake-report-invalid');
    const forged = `@mk/forge-${uniq()}`;
    s.intake.scanOverride.set(forged, (r) => {
      const pkgs = r.packages as { integrity: string }[];
      pkgs[0]!.integrity = pkg({ name: 'other' }).integrity;
      return r;
    });
    const f = await submit(skillPlugin(forged));
    await s.intakeAll();
    expect((await view(f.versionId)).meta.rejectCode).toBe('intake-report-invalid');
  });

  it('REQ-PLG-004 报告异常或崩溃后入库宿主回收', async () => {
    const before = s.intake.calls.filter((c) => c.startsWith('recycle')).length;
    s.intake.failNext = 'intake-crash';
    const v = await submit(skillPlugin(`@mk/crash-${uniq()}`));
    await s.intakeAll();
    expect((await view(v.versionId)).meta).toMatchObject({ state: 'rejected', rejectCode: 'intake-crash' });
    await new Promise((r) => setTimeout(r, 300));
    expect(s.intake.calls.filter((c) => c.startsWith('recycle')).length).toBe(before + 1);
    // intake-crash is retryable.
    expect((await s.req('POST', `/api/admin/market/versions/${v.versionId}/recheck`, s.cookies.ta1!)).statusCode).toBe(204);
    await s.intakeAll();
    expect((await view(v.versionId)).meta.state).toBe('pending-review');
  });

  it('REQ-PLG-004 回收未经新的启动标识确认即排除入库宿主（失败即拒绝）', async () => {
    s.intake.recycleFails = true;
    const name = `@mk/rf-${uniq()}`;
    s.intake.scanOverride.set(name, (r) => ({ ...r, extra: true }));
    const bad = await submit(skillPlugin(name));
    await s.intakeAll();
    expect((await view(bad.versionId)).meta.rejectCode).toBe('intake-report-invalid');
    // The only host never showed a new boot nonce: excluded; the next version fails closed (retryable).
    await new Promise((r) => setTimeout(r, 2500));
    const next = await submit(skillPlugin(`@mk/rf2-${uniq()}`));
    await s.intakeAll();
    expect((await view(next.versionId)).meta).toMatchObject({ state: 'rejected', rejectCode: 'intake-unavailable' });
    // The host restarts (new nonce): it is used again.
    s.intake.recycleFails = false;
    s.intake.boots += 1;
    expect((await s.req('POST', `/api/admin/market/versions/${next.versionId}/recheck`, s.cookies.ta1!)).statusCode).toBe(204);
    await s.intakeAll();
    expect((await view(next.versionId)).meta.state).toBe('pending-review');
  });

  it('REQ-PLG-004 回收前取不到启动标识时宿主一直排除，直到再次成功回收且标识变化', async () => {
    s.intake.healthFails = true;
    const name = `@mk/hf-${uniq()}`;
    s.intake.scanOverride.set(name, (r) => ({ ...r, extra: true }));
    await submit(skillPlugin(name));
    await s.intakeAll();
    await new Promise((r) => setTimeout(r, 500));
    const next = await submit(skillPlugin(`@mk/hf2-${uniq()}`));
    await s.intakeAll();
    expect((await view(next.versionId)).meta.rejectCode).toBe('intake-unavailable');
    // Health answers again, with whatever nonce: re-admission still needs a successful recycle POST first.
    const recyclesBefore = s.intake.calls.filter((c) => c.startsWith('recycle')).length;
    s.intake.healthFails = false;
    expect((await s.req('POST', `/api/admin/market/versions/${next.versionId}/recheck`, s.cookies.ta1!)).statusCode).toBe(204);
    await s.intakeAll();
    expect(s.intake.calls.filter((c) => c.startsWith('recycle')).length).toBeGreaterThan(recyclesBefore);
    const state = (await view(next.versionId)).meta;
    if (state.state !== 'pending-review') {
      await s.req('POST', `/api/admin/market/versions/${next.versionId}/recheck`, s.cookies.ta1!);
      await s.intakeAll();
    }
    expect((await view(next.versionId)).meta.state).toBe('pending-review');
  });

  it('REQ-PLG-004 回收宿主上重叠任务的结果被丢弃并重新运行', async () => {
    // Two jobs run together; the first one's report is malformed: the host recycles, the overlapping job is re-queued
    // (no attempt counted) and finishes on the next pass.
    const bad = `@mk/ovl-bad-${uniq()}`;
    s.intake.scanOverride.set(bad, (r) => ({ ...r, extra: true }));
    const okName = `@mk/ovl-ok-${uniq()}`;
    const a = await submit(skillPlugin(bad));
    const b = await submit(skillPlugin(okName));
    await s.intakeAll();
    expect((await view(a.versionId)).meta.rejectCode).toBe('intake-report-invalid');
    const vb = await view(b.versionId);
    expect(vb.meta.state).toBe('pending-review');
    const attempts = (await s.owner.withOwner((tx) => tx.query<{ intake_attempts: number }>('select intake_attempts from market_versions where id = $1', [b.versionId]))).rows[0]!.intake_attempts;
    expect(attempts).toBeLessThanOrEqual(1);
  });
});

describe('冲突（AC6）', () => {
  it('REQ-PLG-004 比较集合内 name@version 冲突即拒绝，他租户、rejected 与 returned 不算冲突', async () => {
    const dep = `mk-c-${uniq()}`;
    const one = await submit(skillPlugin(`@mk/c1-${uniq()}`, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// 1' } }) }));
    await s.intakeAll();
    expect((await view(one.versionId)).meta.state).toBe('pending-review');
    const two = await submit(skillPlugin(`@mk/c2-${uniq()}`, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// 2' } }) }));
    await s.intakeAll();
    expect((await view(two.versionId)).meta).toMatchObject({ state: 'rejected', rejectCode: 'name-version-conflict' });
    // Another tenant is not in the comparison set.
    const other = await submit(skillPlugin(`@mk/c3-${uniq()}`, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// 3' } }) }), { who: 'ua1', reviewer: 'fallback' });
    await s.intakeAll();
    expect((await view(other.versionId, 'ua1')).meta.state).toBe('pending-review');
    // Returned versions leave the comparison set.
    const sha = (await view(one.versionId, 'ta2')).meta.sha256;
    expect((await s.req('POST', `/api/admin/market/versions/${one.versionId}/decision`, s.cookies.ta2!, { decision: 'return', archiveSha256: sha, comment: '合成退回' })).statusCode).toBe(204);
    const four = await submit(skillPlugin(`@mk/c4-${uniq()}`, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// 4' } }) }));
    await s.intakeAll();
    expect((await view(four.versionId)).meta.state).toBe('pending-review');
  });

  it('REQ-PLG-004 并发的两个冲突候选只有一个进入审核', async () => {
    const dep = `mk-cc-${uniq()}`;
    const a = await submit(skillPlugin(`@mk/cc1-${uniq()}`, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// a' } }) }));
    const b = await submit(skillPlugin(`@mk/cc2-${uniq()}`, '1.0.0', { dep: pkg({ name: dep, files: { 'a.js': '// b' } }) }));
    await s.intakeAll();
    const states = [(await view(a.versionId)).meta, (await view(b.versionId)).meta];
    expect(states.map((m) => m.state).toSorted()).toEqual(['pending-review', 'rejected']);
    expect(states.find((m) => m.state === 'rejected')!.rejectCode).toBe('name-version-conflict');
  });
});

describe('敏感数据与逐包豁免（AC7）', () => {
  it('NFR-SEC-010 根包与登记格式的敏感数据命中不可豁免', async () => {
    const root = await submit(skillPlugin(`@mk/sr-${uniq()}`, '1.0.0', { files: { 'notes.txt': `联系 ${PHONE}` } }));
    await s.intakeAll();
    expect((await view(root.versionId)).meta.rejectCode).toBe('sensitive-root');
    const dep = pkg({ name: `mk-sf-${uniq()}`, files: { 'data.txt': `病历 ${MRN}` } });
    await registry(dep);
    const fmt = await submit(skillPlugin(`@mk/sf-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    expect((await view(fmt.versionId)).meta.rejectCode).toBe('sensitive-registered-format');
    expect(FORMATS[0]!.name).toBe('mrn');
  });

  it('NFR-SEC-010 入库报告、接口与审计不含命中文本', async () => {
    const dep = pkg({ name: `mk-sd-${uniq()}`, files: { 'data.txt': `号码 ${PHONE}`, [`${ID}.txt`]: '合成' } });
    await registry(dep);
    const v = await submit(skillPlugin(`@mk/sd-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    const r = await view(v.versionId);
    expect(r.meta.state).toBe('needs-decision');
    const texts = [JSON.stringify(r), JSON.stringify(await view(v.versionId, 'ta2')), JSON.stringify(await requests()), (await s.req('GET', '/api/admin/market/versions', s.cookies.ta1!)).body];
    const audit = (await s.owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where type like 'market.%'"))).rows.map((x) => x.payload).join('\n');
    for (const t of [...texts, audit]) {
      expect(t).not.toContain(PHONE);
      expect(t).not.toContain(ID);
    }
    expect(JSON.stringify(r.content!.intake.findings)).toContain('<redacted-path-');
  });

  it('NFR-SEC-010 只有平台管理员能建立豁免且须列出全部命中', async () => {
    const dep = pkg({ name: `mk-ex-${uniq()}`, files: { 'data.txt': `号码 ${PHONE}` } });
    await registry(dep);
    const v = await submit(skillPlugin(`@mk/ex-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    expect((await view(v.versionId)).meta.state).toBe('needs-decision');
    const req = (await requests()).find((q) => q.name === dep.name)!;
    expect(req.kind).toBe('sensitive-exemption');
    const body = { kind: 'sensitive-exemption', name: dep.name, version: dep.version, integrity: dep.integrity, detail: req.detail, reason: '合成依赖中的示例号码' };
    expect((await s.req('POST', '/api/platform/market/package-decisions', s.cookies.ta1!, body)).statusCode).toBe(403);
    const partial = await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, { ...body, detail: { findings: [] } });
    expect(partial.statusCode).toBe(400);
    const ok = await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, body);
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().effective).toBe(true);
    expect((await s.req('POST', `/api/admin/market/versions/${v.versionId}/recheck`, s.cookies.ta1!)).statusCode).toBe(204);
    await s.intakeAll();
    expect((await view(v.versionId)).meta.state).toBe('pending-review');
  });

  it('NFR-SEC-010 撤销包决定后依赖它的版本暂停新装', async () => {
    const dep = pkg({ name: `mk-rv-${uniq()}`, files: { 'data.txt': `号码 ${PHONE}` } });
    await registry(dep);
    const v = await submit(skillPlugin(`@mk/rvd-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    const req = (await requests()).find((q) => q.name === dep.name)!;
    const d = (await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, { kind: 'sensitive-exemption', name: dep.name, version: dep.version, integrity: dep.integrity, detail: req.detail, reason: '合成' })).json() as { id: string };
    await s.req('POST', `/api/admin/market/versions/${v.versionId}/recheck`, s.cookies.ta1!);
    await s.intakeAll();
    const sha = (await view(v.versionId, 'ta2')).meta.sha256;
    expect((await s.req('POST', `/api/admin/market/versions/${v.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: sha })).statusCode).toBe(204);
    expect((await s.req('DELETE', `/api/platform/market/package-decisions/${d.id}`, s.cookies.p1!)).statusCode).toBe(204);
    const list = (await s.req('GET', '/api/admin/market/versions', s.cookies.ta1!)).json() as (Meta & { installSuspended: boolean })[];
    expect(list.find((m) => m.versionId === v.versionId)!.installSuspended).toBe(true);
    const audit = (await s.owner.withOwner((tx) => tx.query("select 1 from audit_events where type = 'market.version-suspended' and target = $1", [v.versionId]))).rowCount;
    expect(audit).toBe(1);
  });
});

describe('漏洞（AC8）', () => {
  it('NFR-SEC-010 高危漏洞未经接受即不能进入审核', async () => {
    const dep = pkg({ name: `mk-vu-${uniq()}` });
    s.intake.vulns.set(`${dep.name}@1.0.0`, [{ VulnerabilityID: 'CVE-2099-0001', Severity: 'HIGH' }]);
    const v = await submit(skillPlugin(`@mk/vu-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    expect((await view(v.versionId)).meta.rejectCode).toBe('vulnerable');
    await registry(dep);
    const v2 = await submit(skillPlugin(`@mk/vu2-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    expect((await view(v2.versionId)).meta.state).toBe('needs-decision');
    expect((await requests()).some((q) => q.kind === 'vuln-acceptance' && q.name === dep.name)).toBe(true);
  });

  it('NFR-SEC-010 漏洞接受须有理由、补偿控制与不超过 90 天的到期日，严重级别须第二名平台管理员确认', async () => {
    const dep = pkg({ name: `mk-vc-${uniq()}` });
    s.intake.vulns.set(`${dep.name}@1.0.0`, [{ VulnerabilityID: 'CVE-2099-0002', Severity: 'CRITICAL' }]);
    await registry(dep);
    const v = await submit(skillPlugin(`@mk/vc-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    expect((await view(v.versionId)).meta.state).toBe('needs-decision');
    const base = { kind: 'vuln-acceptance', name: dep.name, version: dep.version, integrity: dep.integrity, detail: { id: 'CVE-2099-0002', severity: 'CRITICAL' }, reason: '合成评估' };
    expect((await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, base)).statusCode).toBe(400);
    // Security review H1: a label lower than the scanner's severity matches no request.
    const mislabelled = await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, { ...base, detail: { id: 'CVE-2099-0002', severity: 'HIGH' }, compensatingControl: '合成补偿', expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    expect(mislabelled.statusCode).toBe(400);
    expect(mislabelled.json().code).toBe('request-mismatch');
    const tooLong = await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, { ...base, compensatingControl: '合成补偿', expiresAt: new Date(Date.now() + 100 * 86_400_000).toISOString() });
    expect(tooLong.statusCode).toBe(400);
    const d = await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, { ...base, compensatingControl: '合成补偿', expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
    expect(d.statusCode, d.body).toBe(201);
    expect(d.json().effective).toBe(false);
    await s.req('POST', `/api/admin/market/versions/${v.versionId}/recheck`, s.cookies.ta1!);
    await s.intakeAll();
    expect((await view(v.versionId)).meta.state).toBe('needs-decision');
    expect((await s.req('POST', `/api/platform/market/package-decisions/${d.json().id}/confirm`, s.cookies.p1!)).statusCode).toBe(409);
    expect((await s.req('POST', `/api/platform/market/package-decisions/${d.json().id}/confirm`, s.cookies.p2!)).statusCode).toBe(204);
    await s.req('POST', `/api/admin/market/versions/${v.versionId}/recheck`, s.cookies.ta1!);
    await s.intakeAll();
    expect((await view(v.versionId)).meta.state).toBe('pending-review');
  });

  it('NFR-SEC-010 到期的漏洞接受由定时任务暂停依赖它的版本', async () => {
    const dep = pkg({ name: `mk-vl-${uniq()}` });
    s.intake.vulns.set(`${dep.name}@1.0.0`, [{ VulnerabilityID: 'CVE-2099-0003', Severity: 'HIGH' }]);
    await registry(dep);
    const v = await submit(skillPlugin(`@mk/vl-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    const d = await s.req('POST', '/api/platform/market/package-decisions', s.cookies.p1!, { kind: 'vuln-acceptance', name: dep.name, version: dep.version, integrity: dep.integrity, detail: { id: 'CVE-2099-0003', severity: 'HIGH' }, reason: '合成', compensatingControl: '合成补偿', expiresAt: new Date(Date.now() + 3_000).toISOString() });
    expect(d.statusCode, d.body).toBe(201);
    await s.req('POST', `/api/admin/market/versions/${v.versionId}/recheck`, s.cookies.ta1!);
    await s.intakeAll();
    const sha = (await view(v.versionId, 'ta2')).meta.sha256;
    expect((await s.req('POST', `/api/admin/market/versions/${v.versionId}/decision`, s.cookies.ta2!, { decision: 'approve', archiveSha256: sha })).statusCode).toBe(204);
    await new Promise((r) => setTimeout(r, 3_500));
    expect(await s.deps.runtime.market!.lapse()).toBeGreaterThanOrEqual(1);
    const list = (await s.req('GET', '/api/admin/market/versions', s.cookies.ta1!)).json() as (Meta & { installSuspended: boolean })[];
    expect(list.find((m) => m.versionId === v.versionId)!.installSuspended).toBe(true);
  });

  it('NFR-SEC-010 漏洞库缺失或按导入记录过期即入库失败', async () => {
    await s.vulndb(new Date(Date.now() - 31 * 86_400_000));
    const v = await submit(skillPlugin(`@mk/old-${uniq()}`));
    await s.intakeAll();
    expect((await view(v.versionId)).meta.rejectCode).toBe('vulndb-unavailable');
    await s.vulndb();
  });

  it('NFR-SEC-010 漏洞扫描的输入由已核对的包清单生成，扫描沙箱看不到归档', async () => {
    const dep = pkg({ name: `mk-sb-${uniq()}` });
    const before = s.intake.calls.length;
    const v = await submit(skillPlugin(`@mk/sb-${uniq()}`, '1.0.0', { dep }));
    await s.intakeAll();
    expect((await view(v.versionId)).meta.state).toBe('pending-review');
    // The vuln call got only the SBOM (its size is recorded; the stand-in has no archive for it).
    expect(s.intake.calls.slice(before).some((c) => c.startsWith('vuln '))).toBe(true);
    const sbom = (await s.owner.withOwner((tx) => tx.query<{ sbom_sha256: Buffer }>('select sbom_sha256 from market_versions where id = $1', [v.versionId]))).rows[0]!.sbom_sha256;
    expect(sbom.length).toBe(32);
  });
});

describe('内核兼容与标识格式（AC11、AC25）', () => {
  it('REQ-PLG-001 engines.dsh 与全部受支持内核版本不兼容即入库被拒', async () => {
    const name = `@mk/eng-${uniq()}`;
    s.intake.incompatible.add(name);
    const v = await submit(skillPlugin(name));
    await s.intakeAll();
    expect((await view(v.versionId)).meta.rejectCode).toBe('engines-incompatible');
    // Docs review L6: the add output tail is only pattern-matched, never stored or audited.
    const row = (await s.owner.withOwner((tx) => tx.query<{ t: string }>('select row_to_json(v)::text as t from market_versions v where id = $1', [v.versionId]))).rows[0]!.t;
    const audit = (await s.owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where type like 'market.%' and target = $1", [v.versionId]))).rows.map((r) => r.payload).join('\n');
    expect(row).not.toContain('ADD-TAIL-');
    expect(audit).not.toContain('ADD-TAIL-');
  });

  it('REQ-PLG-004 参考准备在无网络沙箱中只经该归档的视图安装并记录两种策略的参考行与 MCP 服务器定义', async () => {
    const name = `@mk/ref-${uniq()}`;
    const v = await submit(skillPlugin(name));
    await s.intakeAll();
    const rows = (await s.owner.withOwner((tx) => tx.query<{ reference_rows: Record<string, Record<string, unknown[]>>; kernel_versions: string[]; mcp_servers: Record<string, unknown[]> }>('select reference_rows, kernel_versions, mcp_servers from market_versions where id = $1', [v.versionId]))).rows[0]!;
    expect(rows.kernel_versions).toEqual(['1.0.0']);
    // Spec 045 (security review M1): this stack's kernel has no authoring composition (like 0.2.2-rc.2), so no authoring
    // rows are recorded; with it, authoring rows are recorded too (authoring-market-rows.isolation.test.ts).
    expect(Object.keys(rows.reference_rows['1.0.0']!).toSorted()).toEqual(['personal', 'personal-no-local-tools']);
    expect(rows.reference_rows['1.0.0']!.personal).toEqual([{ id: `fx-${name.split('/').pop()}`, bundle: name, enabled: true }]);
    // Spec 044 (kernel M2): MCP definitions per kernel version (an object; the fake kernel's skill fixture has none).
    expect(rows.mcp_servers).toEqual({ '1.0.0': [] });
    expect((await view(v.versionId)).content!.intake.referenceNote).toBe('一致性数据，非审核依据');
  });
});

describe('标识格式与模型网关一致（AC25）', () => {
  let g: MarketStack;
  beforeAll(async () => {
    g = await marketStack('formats', { gatewayFormats: true });
    await g.vulndb();
  }, 120_000);
  afterAll(async () => g?.close());

  it('NFR-SEC-010 标识格式与模型网关不一致即暂停入库', async () => {
    g.formatsDigest.value = 'f'.repeat(64);
    await g.deps.runtime.market!.checkFormats();
    const pkgName = `@mk/fm-${uniq()}`;
    const e = await g.req('POST', '/api/admin/market/entries', g.cookies.ta1!, { packageName: pkgName, title: '合成', description: '' });
    const r = await g.upload(`/api/admin/market/entries/${e.json().entryId}/versions?reviewerId=${g.members.ta2}`, g.cookies.ta1!, archiveOf(skillPlugin(pkgName)));
    await g.intakeAll();
    const v = (await g.req('GET', `/api/admin/market/versions/${r.json().versionId}`, g.cookies.ta1!)).json() as { meta: Meta };
    expect(v.meta.rejectCode).toBe('intake-unavailable');
    g.formatsDigest.value = identifierFormatsDigest(FORMATS, (t) => createHash('sha256').update(t).digest('hex'));
    await g.deps.runtime.market!.checkFormats();
    expect((await g.req('POST', `/api/admin/market/versions/${r.json().versionId}/recheck`, g.cookies.ta1!)).statusCode).toBe(204);
    await g.intakeAll();
    expect(((await g.req('GET', `/api/admin/market/versions/${r.json().versionId}`, g.cookies.ta1!)).json() as { meta: Meta }).meta.state).toBe('pending-review');
  });
});
