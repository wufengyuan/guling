// Spec 041 T004: intake decision (root binding, dependency specifiers, sensitive data, builds with closure, vulnerabilities,
// requests only for public triples) and the report schema. Synthetic data only.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { baseRowCollision, decideBuilds, decideIntake, decideSensitive, decideVulns, detailSha256, findingDetail, nonRegistrySpecs, parseIntakeReport, ReportInvalid, rootOf, type Finding, type IntakeReport, type PackageDecision, type Triple } from '../src/index.ts';

const integ = (s: string) => `sha512-${createHash('sha512').update(s).digest('base64')}`;
const t = (name: string, version = '1.0.0', seed = name): Triple => ({ name, version, integrity: integ(seed) });
const pkg = (tr: Triple, o: Partial<IntakeReport['packages'][number]> = {}): IntakeReport['packages'][number] => ({
  ...tr, file: `${tr.name.split('/').pop()}-${tr.version}.tgz`, offset: 512, length: 100, hasInstallScript: false, installScripts: [], dependencies: {}, bundled: [], declaresBundle: false, ...o,
});
const ROOT = t('@acme/root');
const DEP = t('dep-a');
function report(o: Partial<IntakeReport> = {}): IntakeReport {
  return {
    format: 1, archiveSha256: 'a'.repeat(64), root: { name: ROOT.name, version: ROOT.version }, rejects: [], packages: [pkg(ROOT), pkg(DEP)], findings: [], redactedPaths: [],
    classification: { executable: false, reasons: [], hasSkills: false, skills: [], contentKinds: [] }, hints: [], display: { readme: null, icon: null }, files: [], ...o,
  };
}
const ctx = (o: Partial<Parameters<typeof decideIntake>[2]> = {}) => ({ entryPackageName: ROOT.name, decisions: [], registry: [], conflicts: [], registeredRules: new Set(['idfmt:mrn']), now: new Date('2026-11-18T00:00:00Z'), ...o });
const decision = (kind: PackageDecision['kind'], tr: Triple, o: Partial<PackageDecision> = {}): PackageDecision => ({ id: 'd1', kind, ...tr, detail: {}, detailSha256: '', severity: null, expiresAt: null, secondApprover: null, ...o });
const f = (pkgIndex: number, o: Partial<Finding> = {}): Finding => ({ package: pkgIndex, location: 'content', path: 'index.js', rule: 'phone-cn', count: 1, ...o });

const withSkills = (skills: unknown[]) => JSON.stringify({ ...report(), classification: { ...report().classification, hasSkills: true, skills } });

describe('根包绑定', () => {
  it('REQ-PLG-004 根包取 manifest.root 且须等于条目的根包名', () => {
    expect(rootOf(report(), ROOT.name)).toEqual({ index: 0 });
    // The uploader's package order does not matter: root found by manifest.root.
    expect(rootOf(report({ packages: [pkg(DEP), pkg(ROOT)] }), ROOT.name)).toEqual({ index: 1 });
    expect(rootOf(report(), 'other')).toEqual({ index: -1, code: 'root-mismatch' });
    // A dependency disguised as the root: manifest.root names a dependency, not the entry.
    expect(decideIntake(report({ root: { name: DEP.name, version: DEP.version } }), [], ctx()).codes).toContain('root-mismatch');
    expect(rootOf(report({ root: null }), ROOT.name).code).toBe('root-missing');
    expect(rootOf(report({ root: { name: ROOT.name, version: '9.9.9' } }), ROOT.name).code).toBe('root-missing');
  });
});

describe('依赖说明', () => {
  const SPECS = ['file:../x', 'link:../x', 'git+https://example.invalid/x.git', 'github:acme/x', 'https://example.invalid/x.tgz', 'workspace:*', 'npm:other@1.0.0'];
  it.each(SPECS)('REQ-PLG-006 任何包中的非注册表依赖说明使入库被拒（%s）', (spec) => {
    for (const where of [0, 1]) {
      const packages = [pkg(ROOT), pkg(DEP)];
      packages[where] = { ...packages[where]!, dependencies: { optionalDependencies: { x: spec } } };
      expect(nonRegistrySpecs(packages)).toEqual([where]);
      expect(decideIntake(report({ packages }), [], ctx()).codes).toContain('non-registry-spec');
    }
  });
  it('REQ-PLG-006 注册表版本与范围通过', () => {
    expect(nonRegistrySpecs([pkg(ROOT, { dependencies: { dependencies: { a: '^1.2.3', b: '1.x || >=2.0.0 <3', c: '~1.0.0' } } })])).toEqual([]);
  });
});

describe('敏感数据', () => {
  it('NFR-SEC-010 根包与登记格式的敏感数据命中不可豁免', () => {
    const regs = [t('dep-a')];
    expect(decideSensitive([f(0)], [ROOT, DEP], 0, [], regs, new Set()).codes).toEqual(['sensitive-root']);
    expect(decideSensitive([f(0, { location: 'path', path: '<redacted-path-1>' })], [ROOT, DEP], 0, [], regs, new Set()).codes).toEqual(['sensitive-root']);
    const reg = decideSensitive([f(1, { rule: 'idfmt:mrn' })], [ROOT, DEP], 0, [decision('sensitive-exemption', DEP, { detailSha256: detailSha256(findingDetail([f(1, { rule: 'idfmt:mrn' })])) })], regs, new Set(['idfmt:mrn']));
    expect(reg.codes).toEqual(['sensitive-registered-format']);
  });

  it('NFR-SEC-010 豁免按三元组与完整命中清单判定，任一变化即失效', () => {
    const findings = [f(1), f(1, { path: 'lib/a.js', rule: 'id-card-cn', count: 2 })];
    const sha = detailSha256(findingDetail(findings));
    const regs = [DEP];
    expect(decideSensitive(findings, [ROOT, DEP], 0, [decision('sensitive-exemption', DEP, { detailSha256: sha })], regs, new Set())).toEqual({ codes: [], requests: [] });
    // One more finding: the exemption no longer matches, a request is registered.
    const more = [...findings, f(1, { path: 'lib/b.js' })];
    const r = decideSensitive(more, [ROOT, DEP], 0, [decision('sensitive-exemption', DEP, { detailSha256: sha })], regs, new Set());
    expect(r.codes).toEqual([]);
    expect(r.requests).toEqual([{ kind: 'sensitive-exemption', ...DEP, detail: findingDetail(more) }]);
    // Another integrity value of the same name@version: not the exempted triple.
    const other = t('dep-a', '1.0.0', 'other-bytes');
    expect(decideSensitive(findings, [ROOT, other], 0, [decision('sensitive-exemption', DEP, { detailSha256: sha })], [other], new Set()).requests).toHaveLength(1);
  });

  it('NFR-SEC-010 不在公共注册表记录中的依赖包不可豁免', () => {
    expect(decideSensitive([f(1)], [ROOT, DEP], 0, [], [], new Set()).codes).toEqual(['sensitive-dependency-unverifiable']);
    expect(decideSensitive([f(1)], [ROOT, DEP], 0, [], [t('dep-a', '1.0.0', 'differs')], new Set()).codes).toEqual(['sensitive-dependency-unverifiable']);
  });

  it('NFR-SEC-010 命中按三元组归属而不是按包名', () => {
    // Two packages with the same name in the archive (different versions): the finding belongs to index 2 only.
    const old = t('dep-a', '0.9.0');
    const r = decideSensitive([f(2)], [ROOT, DEP, old], 0, [], [DEP, old], new Set());
    expect(r.requests.map((q) => `${q.name}@${q.version}`)).toEqual(['dep-a@0.9.0']);
  });

  it('REQ-PLG-004 命中与拒绝原因不截断', () => {
    const many = Array.from({ length: 120 }, (_, i) => f(1, { path: `f${i}.js` }));
    const r = decideSensitive(many, [ROOT, DEP], 0, [], [DEP], new Set());
    expect((r.requests[0]!.detail as { findings: unknown[] }).findings).toHaveLength(120);
  });
});

describe('构建脚本', () => {
  const S = { ...DEP, hasInstallScript: true, installScripts: ['postinstall'] };
  it('NFR-SEC-010 未批准的构建脚本使入库进入待决定或被拒', () => {
    expect(decideBuilds([{ ...ROOT, hasInstallScript: false }, S], [], [ROOT, DEP])).toEqual({ codes: [], requests: [{ kind: 'build-approval', ...DEP, detail: { scripts: ['postinstall'] } }] });
    expect(decideBuilds([{ ...ROOT, hasInstallScript: false }, S], [decision('build-approval', DEP)], [ROOT, DEP])).toEqual({ codes: [], requests: [] });
    expect(decideIntake(report({ packages: [pkg(ROOT), pkg(DEP, { hasInstallScript: true, installScripts: ['install'] })] }), [], ctx({ registry: [ROOT, DEP] })).outcome).toBe('needs-decision');
  });
  it('NFR-SEC-010 执行构建的代中有任何取得的包不在公共注册表记录中即拒绝构建（入库：归档中一个非公共包）', () => {
    // ROOT is not public: the archive with an install script cannot be built at all.
    expect(decideBuilds([{ ...ROOT, hasInstallScript: false }, S], [decision('build-approval', DEP)], [DEP]).codes).toEqual(['build-closure-unverifiable']);
    expect(decideIntake(report({ packages: [pkg(ROOT), pkg(DEP, { hasInstallScript: true })] }), [], ctx({ registry: [DEP] })).codes).toContain('build-closure-unverifiable');
  });
});

const now = new Date('2026-11-18T00:00:00Z');
const v = (severity: 'HIGH' | 'CRITICAL' | 'MEDIUM') => ({ ...DEP, id: 'CVE-2026-0001', severity });
const accDetail = (id: string, severity: string) => ({ detail: { id, severity }, detailSha256: detailSha256({ id, severity }), severity });
const acc = (o: Partial<PackageDecision> = {}) => decision('vuln-acceptance', DEP, { ...accDetail('CVE-2026-0001', String(o.severity ?? 'HIGH')), expiresAt: new Date('2026-12-01T00:00:00Z'), ...o });
const ok = () => JSON.stringify(report({ findings: [f(1)], files: [{ package: 0, path: 'package.json', size: 10, sha256: 'b'.repeat(64) }] }));
describe('漏洞', () => {
  it('NFR-SEC-010 高危漏洞未经接受即不能进入审核', () => {
    expect(decideVulns([v('MEDIUM')], [], [], now)).toEqual({ codes: [], requests: [] });
    expect(decideVulns([v('HIGH')], [], [], now).codes).toEqual(['vulnerable']);
    expect(decideVulns([v('HIGH')], [], [DEP], now).requests).toEqual([{ kind: 'vuln-acceptance', ...DEP, detail: { id: 'CVE-2026-0001', severity: 'HIGH' } }]);
    expect(decideVulns([v('HIGH')], [acc()], [DEP], now)).toEqual({ codes: [], requests: [] });
  });
  it('NFR-SEC-010 漏洞接受须有理由、补偿控制与不超过 90 天的到期日，严重级别须第二名平台管理员确认', () => {
    expect(decideVulns([v('CRITICAL')], [acc({ severity: 'CRITICAL' })], [DEP], now).requests).toHaveLength(1);
    expect(decideVulns([v('CRITICAL')], [acc({ severity: 'CRITICAL', secondApprover: 'p2' })], [DEP], now)).toEqual({ codes: [], requests: [] });
    expect(decideVulns([v('HIGH')], [acc(accDetail('CVE-2026-9999', 'HIGH'))], [DEP], now).requests).toHaveLength(1);
  });
  it('NFR-SEC-010 漏洞接受的级别取扫描结果：标错级别或接受后级别升高即不再被承认', () => {
    // Accepted as HIGH (mislabelled, or the database later raised the finding to CRITICAL): the CRITICAL finding needs its own decision.
    expect(decideVulns([v('CRITICAL')], [acc()], [DEP], now).requests).toEqual([{ kind: 'vuln-acceptance', ...DEP, detail: { id: 'CVE-2026-0001', severity: 'CRITICAL' } }]);
    // A CRITICAL finding with an acceptance labelled HIGH but carrying a second approver still does not match.
    expect(decideVulns([v('CRITICAL')], [acc({ secondApprover: 'p2' })], [DEP], now).requests).toHaveLength(1);
  });
  it('NFR-SEC-010 过期的漏洞接受不再被承认', () => {
    expect(decideVulns([v('HIGH')], [acc({ expiresAt: new Date('2026-11-17T23:59:59Z') })], [DEP], now).requests).toHaveLength(1);
    expect(decideVulns([v('HIGH')], [acc({ expiresAt: null })], [DEP], now).requests).toHaveLength(1);
  });
});

describe('总判定', () => {
  it('REQ-PLG-004 只有公共注册表记录中的三元组可请求决定；冲突与沙箱拒绝原因整体拒绝', () => {
    expect(decideIntake(report(), [], ctx())).toEqual({ outcome: 'pending-review', codes: [], requests: [] });
    expect(decideIntake(report(), [], ctx({ conflicts: ['dep-a@1.0.0'] })).codes).toEqual(['name-version-conflict']);
    const r = decideIntake(report({ rejects: [{ code: 'lockfile-mismatch' }, { code: 'unsafe-path', package: 1, path: 'x' }] }), [], ctx());
    expect(r).toEqual({ outcome: 'rejected', codes: ['lockfile-mismatch', 'unsafe-path'], requests: [] });
  });
});

describe('报告模式', () => {
  it('REQ-PLG-004 入库报告不符合模式即拒绝', () => {
    expect(parseIntakeReport(ok()).findings).toHaveLength(1);
    const bad = (mut: (r: Record<string, unknown>) => void) => {
      const r = JSON.parse(ok()) as Record<string, unknown>;
      mut(r);
      return () => parseIntakeReport(JSON.stringify(r));
    };
    expect(bad((r) => (r.extra = 1))).toThrow(ReportInvalid);
    expect(bad((r) => ((r.packages as Record<string, unknown>[])[0]!.integrity = 'md5-x'))).toThrow(ReportInvalid);
    expect(bad((r) => ((r.findings as Record<string, unknown>[])[0]!.package = 7))).toThrow(ReportInvalid);
    expect(bad((r) => ((r.findings as Record<string, unknown>[])[0]!.text = '13800000000'))).toThrow(ReportInvalid);
    expect(bad((r) => ((r.hints as unknown[]).push({ kind: 'other', package: 0 })))).toThrow(ReportInvalid);
    expect(bad((r) => (r.archiveSha256 = 'A'.repeat(64)))).toThrow(ReportInvalid);
    expect(() => parseIntakeReport('{"__proto__":{}}')).toThrow(ReportInvalid);
    expect(() => parseIntakeReport('not json')).toThrow(ReportInvalid);
    expect(() => parseIntakeReport(' '.repeat(8 * 1024 * 1024 + 1))).toThrow(ReportInvalid);
  });
  it('REQ-PLG-004 命中超过上限整体拒绝（模式上限 50 000）', () => {
    const r = JSON.parse(ok()) as { findings: unknown[] };
    r.findings = Array.from({ length: 50_001 }, () => f(1));
    expect(() => parseIntakeReport(JSON.stringify(r))).toThrow(ReportInvalid);
  });
});

describe('规格 042 入库记录 skill 正文与行冲突', () => {
  it('REQ-PLG-007 入库记录 SKILL.md 正文并经敏感数据扫描', () => {
    expect(parseIntakeReport(withSkills([{ name: 's', description: 'd', body: '# 正文' }])).classification.skills[0]).toEqual({ name: 's', description: 'd', body: '# 正文' });
    expect(parseIntakeReport(withSkills([{ name: 's', description: 'd', bodyOmitted: 'sensitive' }])).classification.skills[0]).toMatchObject({ bodyOmitted: 'sensitive' });
    // A body and an omission reason together, an unknown reason, an oversized body or an over-budget version: invalid report.
    expect(() => parseIntakeReport(withSkills([{ name: 's', description: 'd', body: 'x', bodyOmitted: 'budget' }]))).toThrow();
    expect(() => parseIntakeReport(withSkills([{ name: 's', description: 'd', bodyOmitted: 'other' }]))).toThrow();
    expect(() => parseIntakeReport(withSkills([{ name: 's', description: 'd', body: 'x'.repeat(65_537) }]))).toThrow();
    const many = [...Array(17)].map((_, i) => ({ name: `s${i}`, description: 'd', body: 'y'.repeat(65_000) }));
    expect(() => parseIntakeReport(withSkills(many))).toThrow();
  });

  it('REQ-PLG-004 插件行与基础行同名即拒绝入库', () => {
    const base = [{ id: 'tool-bash', bundle: '@deepseek-ai/dsh-base', enabled: true }];
    expect(baseRowCollision([{ id: 'fx-x', bundle: '@x/p', enabled: true }], base)).toBe(false);
    expect(baseRowCollision([{ id: 'tool-bash', bundle: '@x/p', enabled: false }], base)).toBe(true);
  });
});
