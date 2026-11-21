// Spec 040 T007: deterministic fixture archives, manifest check, static classification, install scripts by content,
// dependency spec and base-name rules, bundleDependencies. Synthetic packages only (written under guling/.tmp).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildAll, buildArchive, checkFileName, closure, compare, FixtureBuildError, packDir, readArchive, readManifest, REPO, writeArtifacts, type BuiltPackage } from '../src/index.ts';

const tmp = mkdtempSync(join(REPO, '.tmp', 'plugin-fixtures-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
function pkg(name: string, files: Record<string, string>, manifest: Record<string, unknown> = {}): string {
  const dir = join(tmp, name.replace(/[@/]/g, '_'), String(Math.random()).slice(2, 8));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...manifest }));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  return dir;
}
const bundle = { dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };

describe('REQ-PLG-001 / REQ-KER-011 夹具构建（规格 040 T007）', () => {
  it('REQ-KER-011 同一输入得到同一归档杂凑，归档可读回', () => {
    const a = buildAll();
    const b = buildAll();
    expect(a.map((x) => x.sha256)).toEqual(b.map((x) => x.sha256));
    const back = readArchive(a[0]!.bytes);
    expect(back.doc.packages.map((p) => p.integrity)).toEqual(a[0]!.packages.map((p) => p.integrity));
  });

  it('REQ-KER-011 清单与夹具源码一致；清单不符即 --check 失败', () => {
    const built = buildAll();
    const manifest = readManifest();
    expect(compare(built, manifest)).toEqual([]);
    const name = Object.keys(manifest.fixtures)[0]!;
    const tampered = structuredClone(manifest);
    tampered.fixtures[name]!.sha256 = '0'.repeat(64);
    expect(compare(built, tampered)).toEqual([`${name}: archive or metadata differs from the manifest`]);
    const missing = structuredClone(manifest);
    delete missing.fixtures[name];
    expect(compare(built, missing)[0]).toMatch(/not in the manifest/);
  });

  it('REQ-KER-011 静态分类：纯 skill 不可执行，其余可执行', () => {
    const byName = Object.fromEntries(buildAll().map((b) => [b.fixture, b.entry]));
    expect(byName['skills-md']).toMatchObject({ executableStatic: false, hasSkills: true });
    expect(byName['skills-md']!.skills).toEqual([{ name: 'fixture-notes', description: 'Write tidy synthetic meeting notes (fixture skill).' }]);
    for (const f of ['host-tool', 'js-patch', 'mcp-stdio', 'probe-bundle', 'redteam-bundle', 'client-and-commands', 'build-script']) expect(byName[f]!.executableStatic, f).toBe(true);
    // a skill directory with a script, a bin entry, a stray !!js
    const sh = packDir(pkg('@x/sh', { 'cordis.patch.yml': '- insert: []\n', 'skills/a/SKILL.md': '---\nname: a\n---\n', 'skills/a/run.sh': 'echo' }, bundle));
    expect(buildArchive('sh', sh, []).entry.executableStatic).toBe(true);
    const bin = packDir(pkg('@x/bin', { 'cordis.patch.yml': '- insert: []\n', 'tool.md': '' }, { ...bundle, bin: { t: './tool.md' } }));
    expect(buildArchive('bin', bin, []).entry.executableStatic).toBe(true);
    const js = packDir(pkg('@x/js', { 'cordis.patch.yml': "- id: tools\n  config:\n    x: !!js process.exit(1)\n" }, bundle));
    expect(buildArchive('js', js, []).entry.executableStatic).toBe(true);
    // the own-path idiom for another package is code too
    const other = packDir(pkg('@x/idiom', { 'cordis.patch.yml': "- id: s\n  config:\n    customSkillDirs:\n      - !!js process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:path').dirname(process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('@x/other/package.json')), 'skills')\n" }, bundle));
    expect(buildArchive('idiom', other, []).entry.executableStatic).toBe(true);
  });

  it('NFR-SEC-010 安装脚本按包文件内容判定（钩子或 binding.gyp）', () => {
    const byName = Object.fromEntries(buildAll().map((b) => [b.fixture, b.entry]));
    expect(byName['build-script']!.packages[0]!.hasInstallScript).toBe(true);
    expect(byName['native-gyp']!.packages[0]!.hasInstallScript).toBe(true);
    expect(byName['host-tool']!.packages[0]!.hasInstallScript).toBe(false);
    expect(packDir(pkg('@x/pre', { 'cordis.patch.yml': '' }, { scripts: { preinstall: 'x' } })).hasInstallScript).toBe(true);
    expect(packDir(pkg('@x/test', { 'cordis.patch.yml': '' }, { scripts: { test: 'x', prepare: 'y' } })).hasInstallScript).toBe(false);
  });

  it('NFR-SEC-010 file:、link:、workspace:、git、地址与 npm: 别名的依赖说明被拒', () => {
    const dep = packDir(pkg('@x/dep', { 'index.md': '' }));
    const pool = new Map<string, BuiltPackage>([[dep.name, dep]]);
    for (const spec of ['file:../dep', 'link:../dep', 'workspace:*', 'git+https://example.invalid/x.git', 'github:x/y', 'https://example.invalid/x.tgz', 'npm:@x/dep@1.0.0', 'latest', '1.0.0#x']) {
      const root = packDir(pkg('@x/root', { 'index.md': '' }, { dependencies: { '@x/dep': spec } }));
      expect(() => closure(root, pool), spec).toThrow(FixtureBuildError);
    }
    for (const field of ['optionalDependencies', 'peerDependencies']) {
      const root = packDir(pkg('@x/root2', { 'index.md': '' }, { [field]: { '@x/dep': 'file:../dep' } }));
      expect(() => closure(root, pool), field).toThrow(/non-registry/);
    }
    const ok = packDir(pkg('@x/root3', { 'index.md': '' }, { dependencies: { '@x/dep': '^1.0.0' } }));
    expect(closure(ok, pool).map((p) => p.name)).toEqual(['@x/dep']);
  });

  it('NFR-SEC-010 包文件基名不等于包名被拒；bundleDependencies 被列出', () => {
    expect(() => checkFileName('@x/a', '1.0.0', 'b-1.0.0.tgz')).toThrow(/base name/);
    expect(() => checkFileName('@x/a', '1.0.0', 'a-1.0.0.tgz')).not.toThrow();
    const bd = packDir(pkg('@x/bd', { 'cordis.patch.yml': '- insert: []\n', 'node_modules/ignored.js': '' }, { ...bundle, bundleDependencies: ['inner'] }));
    expect(buildArchive('bd', bd, []).entry.bundled).toEqual(['inner']);
  });

  it('NFR-SEC-008 红队夹具只在 isolation 产物中', () => {
    const out = join(tmp, 'out');
    writeArtifacts(buildAll(), readManifest(), out);
    const def = JSON.parse(readFileSync(join(out, 'default', 'manifest.json'), 'utf8'));
    const iso = JSON.parse(readFileSync(join(out, 'isolation', 'manifest.json'), 'utf8'));
    for (const f of ['redteam-bundle', 'redteam-kernel-row']) {
      expect(Object.keys(def.fixtures)).not.toContain(f);
      expect(Object.keys(iso.fixtures)).toContain(f);
    }
    expect(Object.keys(iso.fixtures).length).toBe(Object.keys(def.fixtures).length + 2);
  });

  it('NFR-SEC-008 只含配置的红队夹具静态分类为不可执行，包清单带 loadable（规格 050 AC7）', () => {
    const byName = Object.fromEntries(buildAll().map((b) => [b.fixture, b.entry]));
    expect(byName['redteam-kernel-row']).toMatchObject({ executableStatic: false, hasSkills: false, profiles: ['isolation'] });
    expect(byName['redteam-kernel-row']!.packages).toEqual([expect.objectContaining({ name: '@guling-fixture/redteam-kernel-row', loadable: false, bundled: [] })]);
    expect(byName['host-tool']!.packages[0]).toMatchObject({ loadable: true });
    // No fixture (nor any of its dependencies) carries a package of the kernel's scope.
    for (const b of Object.values(byName)) for (const p of b.packages) expect(p.name.startsWith('@deepseek-ai/'), p.name).toBe(false);
  });
});
