// Spec 043 AC8 (core): the draft decision over a validated intake report — structure, root-package sensitive findings,
// dependency findings only for triples already decided at intake, traceability to the served packages and the author view,
// install scripts, name collisions and reserved root names (case-insensitive). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { decideDraft, type DraftContext, type IntakeReport, type ReportPackage, type Triple } from '../src/index.ts';

const integrity = (c: string) => `sha512-${c.repeat(86)}==`;
const ROOT: Triple = { name: '@guling-e2e/authored-echo', version: '1.0.0', integrity: integrity('A') };
const DEP: Triple = { name: '@guling-fixture/mcp-util', version: '1.0.0', integrity: integrity('B') };
const pkg = (t: Triple, o: Partial<ReportPackage> = {}): ReportPackage => ({ ...t, file: `${t.name.split('/').pop()}-${t.version}.tgz`, offset: 0, length: 1, hasInstallScript: false, installScripts: [], dependencies: {}, bundled: [], declaresBundle: false, ...o });
function report(o: Partial<IntakeReport> = {}): IntakeReport {
  return { format: 1, archiveSha256: 'a'.repeat(64), root: { name: ROOT.name, version: ROOT.version }, rejects: [], packages: [pkg(ROOT, { dependencies: { dependencies: { [DEP.name]: '^1.0.0' } } }), pkg(DEP)], findings: [], redactedPaths: [], classification: { executable: true, reasons: [], hasSkills: false, skills: [], contentKinds: [] }, hints: [], display: { readme: null, icon: null }, files: [], ...o };
}
const scopePrep = { kernelScopePackage: (n: string) => n.startsWith('@deepseek-ai/') } as unknown as DraftContext['kernelPreps'][number];
const ctx = (o: Partial<DraftContext> = {}): DraftContext => ({ served: [{ name: DEP.name, version: DEP.version }], viewTriples: [DEP], acceptedTriples: [DEP], reservedRootNames: new Set(), collisions: [], registeredRules: new Set(['mrn-registered']), kernelPreps: [scopePrep], ...o });

describe('规格 043 AC8 草稿判定（core）', () => {
  it('REQ-PLG-005 合格的草稿就绪', () => {
    expect(decideDraft(report(), ctx())).toEqual({ outcome: 'ready', codes: [], findings: [] });
  });

  it('NFR-SEC-010 草稿根包中的敏感数据命中即拒绝且不回显命中文本', () => {
    const r = report({ findings: [{ package: 0, location: 'content', path: 'index.js', rule: 'phone-cn', count: 2 }, { package: 0, location: 'path', path: '<redacted-path-1>', rule: 'id-card-cn', count: 1 }] });
    const d = decideDraft(r, ctx());
    expect(d).toMatchObject({ outcome: 'rejected', codes: ['sensitive-root'] });
    expect(d.findings).toEqual([{ package: 0, location: 'content', path: 'index.js', rule: 'phone-cn', count: 2 }, { package: 0, location: 'path', path: '<redacted-path-1>', rule: 'id-card-cn', count: 1 }]);
    // registered formats anywhere (also a dependency) cannot be accepted
    expect(decideDraft(report({ findings: [{ package: 1, location: 'string', path: 'index.js', rule: 'mrn-registered', count: 1 }] }), ctx()).codes).toEqual(['sensitive-registered-format']);
  });

  it('NFR-SEC-010 草稿依赖包的命中只在三元组属于已发布归档或本人无未决决定的待审归档时接受', () => {
    const r = report({ findings: [{ package: 1, location: 'content', path: 'index.js', rule: 'phone-cn', count: 1 }] });
    expect(decideDraft(r, ctx()).outcome).toBe('ready');
    expect(decideDraft(r, ctx({ acceptedTriples: [] }))).toMatchObject({ outcome: 'rejected', codes: ['sensitive-dependency-unverifiable'] });
    // the same name and version with another integrity value is a different triple
    expect(decideDraft(r, ctx({ acceptedTriples: [{ ...DEP, integrity: integrity('C') }] })).codes).toEqual(['sensitive-dependency-unverifiable']);
  });

  it('REQ-PLG-005 归档中的依赖包须可追溯到本次取得的包与作者视图', () => {
    expect(decideDraft(report(), ctx({ served: [] })).codes).toEqual(['pack-untraceable']);
    expect(decideDraft(report(), ctx({ viewTriples: [] })).codes).toEqual(['pack-untraceable']);
    const extra: Triple = { name: '@guling-x/not-in-view', version: '1.0.0', integrity: integrity('D') };
    expect(decideDraft(report({ packages: [...report().packages, pkg(extra)] }), ctx()).codes).toEqual(['pack-untraceable']);
  });

  it('REQ-PLG-005 带安装脚本的草稿被拒（根包与依赖包各一）', () => {
    expect(decideDraft(report({ packages: [pkg(ROOT, { hasInstallScript: true, installScripts: ['postinstall'] }), pkg(DEP)] }), ctx()).codes).toEqual(['draft-install-script']);
    expect(decideDraft(report({ packages: [pkg(ROOT), pkg(DEP, { hasInstallScript: true, installScripts: ['install'] })] }), ctx()).codes).toEqual(['draft-install-script']);
  });

  it('REQ-PLG-005 草稿包名与基础组合包、patch 层或有效集中其他归档同名即被拒（含大小写变体）', () => {
    expect(decideDraft(report(), ctx({ collisions: [{ name: '@guling-e2e/AUTHORED-echo' }] })).codes).toEqual(['draft-name-collision']);
    expect(decideDraft(report(), ctx({ collisions: [{ name: '@deepseek-ai/dsh-base' }, { name: '@GULING-FIXTURE/mcp-util' }] })).codes).toEqual(['draft-name-collision']);
    // a dependency shared with another archive of the effective set (identical triple) is not a collision
    expect(decideDraft(report(), ctx({ collisions: [{ name: DEP.name, triple: DEP }] })).outcome).toBe('ready');
    expect(decideDraft(report(), ctx({ collisions: [{ name: DEP.name, triple: { ...DEP, integrity: integrity('E') } }] })).codes).toEqual(['draft-name-collision']);
    // the root package never shares
    expect(decideDraft(report(), ctx({ collisions: [{ name: ROOT.name, triple: ROOT }] })).codes).toEqual(['draft-name-collision']);
    expect(decideDraft(report(), ctx({ reservedRootNames: new Set(['@guling-e2e/authored-echo']) })).codes).toEqual(['draft-name-reserved']);
  });

  it('REQ-PLG-005 结构类原因码原样拒绝', () => {
    expect(decideDraft(report({ rejects: [{ code: 'unsafe-entry' }] }), ctx()).codes).toEqual(['unsafe-entry']);
    expect(decideDraft(report({ root: null }), ctx()).codes).toContain('root-missing');
    expect(decideDraft(report({ packages: [pkg(ROOT, { dependencies: { dependencies: { x: 'git+https://example.invalid/x.git' } } }), pkg(DEP)] }), ctx()).codes).toContain('non-registry-spec');
  });
});

describe('规格 050 草稿含内核作用域的包', () => {
  it('REQ-PLG-005 草稿含内核作用域的包即以 kernel-package-row 拒绝', () => {
    const impostor: Triple = { name: '@deepseek-ai/dsh-tool-bash', version: '9.0.0', integrity: integrity('K') };
    const withPkg = report({ packages: [pkg(ROOT), pkg(impostor)] });
    expect(decideDraft(withPkg, ctx({ served: [{ name: impostor.name, version: impostor.version }], viewTriples: [impostor] })).codes).toContain('kernel-package-row');
    // A bundledDependencies name, and a file path through node_modules/<kernel scope>/.
    expect(decideDraft(report({ packages: [pkg(ROOT, { bundled: ['@deepseek-ai/dsh-tool-web'] }), pkg(DEP)] }), ctx()).codes).toEqual(['kernel-package-row']);
    expect(decideDraft(report({ files: [{ package: 0, path: 'node_modules/@deepseek-ai/dsh-tool-bash/index.js', size: 1, sha256: 'c'.repeat(64) }] }), ctx()).codes).toEqual(['kernel-package-row']);
    // A kernel without the scope check counts every package as in scope (fail closed); no kernel with preparation: no check.
    expect(decideDraft(report(), ctx({ kernelPreps: [{} as DraftContext['kernelPreps'][number]] })).codes).toEqual(['kernel-package-row']);
    expect(decideDraft(report(), ctx({ kernelPreps: [] })).outcome).toBe('ready');
  });
});
