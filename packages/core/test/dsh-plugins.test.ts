// Spec 040 design 3.1 / 3.3: effective plugin set (fixture source), executable judgements (sticky), preparation and
// rebuild planning, expected rows, exact row comparison, served-package traceability, composition decisions.
import { describe, expect, it } from 'vitest';
import type { KernelRow } from '@guling/kernel-port';
import { assertPluginsSupported, checkServed, compareRows, compositionPolicyFor, executableNow, expectedRows, FixturePluginSet, needsPreparation, needsRebuild, nextPlugins, type PluginArchiveRef } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';
const M = '33333333-3333-4333-8333-333333333333';
const row = (id: string, enabled = true, bundle = '@deepseek-ai/dsh-base'): KernelRow => ({ id, bundle, enabled });
const ref = (sha: string, o: Partial<PluginArchiveRef> = {}): PluginArchiveRef => ({
  sha256: sha.repeat(64).slice(0, 64), label: sha, root: { name: `@guling-fixture/${sha}`, version: '1.0.0' }, executableStatic: false, hasSkills: false, skills: [],
  packages: [{ name: `@guling-fixture/${sha}`, version: '1.0.0', integrity: 'sha512-x', hasInstallScript: false }],
  referenceRows: { '0.2.2-rc.1': { personal: [row(`fx-${sha}`, true, `@guling-fixture/${sha}`)], 'personal-no-local-tools': [row(`fx-${sha}`, true, `@guling-fixture/${sha}`)] } }, ...o,
});

const pk = (name: string, integrity: string, hasInstallScript = false) => ({ name, version: '1.0.0', integrity, hasInstallScript });
const adm = (name: string, integrity: string, approved: boolean, publicRecord = true) => ({ name, version: '1.0.0', integrity, approved, publicRecord });

describe('REQ-KER-011 / REQ-EGR-005 有效插件集与可执行判定（规格 040 设计 3.1）', () => {
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const files = (assign: unknown, manifest: unknown, t = 1) => ({ read: (p: string) => JSON.stringify(p === 'a' ? assign : manifest), mtime: () => t });
  const manifest = { format: 1, fixtures: { one: { ...ref('a'), profiles: ['default'] }, two: { ...ref('b'), profiles: ['default'] } } };

  it('REQ-KER-011 夹具指派按租户、空间、成员与用途合并', async () => {
    const src = new FixturePluginSet({ assignmentsPath: 'a', manifestPath: 'm', files: files([{ tenantId: T, fixtures: ['one'] }, { tenantId: T, spaceId: S, memberId: M, fixtures: ['two'] }, { tenantId: T, purpose: 'research', fixtures: ['two'] }], manifest) });
    expect((await src.resolve(T, M, S, 'clinical')).map((r) => r.label)).toEqual(['one', 'two']);
    expect((await src.resolve(T, 'other', S, 'clinical')).map((r) => r.label)).toEqual(['one']);
    expect((await src.resolve(T, 'other', S, 'research')).map((r) => r.label)).toEqual(['one', 'two']);
    expect(await src.resolve('another-tenant', M, S, 'clinical')).toEqual([]);
  });

  it('REQ-EGR-005 插件集来源出错即抛 plugin-set-unavailable，从不当作空集', async () => {
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this case
    const bad = (assign: unknown, m: unknown = manifest) => new FixturePluginSet({ assignmentsPath: 'a', manifestPath: 'm', files: files(assign, m) });
    for (const src of [bad([{ tenantId: T, fixtures: ['missing'] }]), bad({ not: 'an array' }), bad([], { format: 2 }), new FixturePluginSet({ assignmentsPath: 'a', manifestPath: 'm', files: { read: () => '{oops', mtime: () => 1 } }), new FixturePluginSet({ assignmentsPath: 'a', manifestPath: 'm', files: { read: () => { throw new Error('ENOENT'); }, mtime: () => 1 } })]) {
      await expect(src.resolve(T, M, S, 'clinical')).rejects.toMatchObject({ publicCode: 'plugin-set-unavailable' });
    }
  });

  it('REQ-EGR-005 本地工具开启时携带 skill 的归档算可执行，关闭后仍粘滞', () => {
    const skill = ref('s', { hasSkills: true });
    expect(executableNow(skill, true)).toBe(true);
    expect(executableNow(skill, false)).toBe(false);
    expect(executableNow(ref('x', { executableStatic: true }), false)).toBe(true);
    // on → off: sticky
    const first = nextPlugins([skill], true, undefined, false);
    expect(first[0]!.executable).toBe(true);
    const second = nextPlugins([skill], false, { plugins: first }, false);
    expect(second[0]!.executable).toBe(true);
    // a rebuild resets the sticky value
    expect(nextPlugins([skill], false, { plugins: second }, true)[0]!.executable).toBe(false);
    // never executable while local tools stayed off
    expect(nextPlugins([skill], false, undefined, false)[0]!.executable).toBe(false);
  });
});

describe('REQ-KER-011 准备与重建规划（规格 040 设计 3.3）', () => {
  const V = '0.2.2-rc.1';
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const p = (sha: string, executable: boolean) => ({ sha256: sha.repeat(64).slice(0, 64), name: sha, version: '1.0.0', executable });

  it('REQ-KER-011 needsPreparation：没有成功的上一代、插件集或内核版本变化', () => {
    expect(needsPreparation(undefined, { plugins: [], kernelVersion: V })).toBe(true);
    expect(needsPreparation({ plugins: [p('a', false)], kernelVersion: V }, { plugins: [p('a', true)], kernelVersion: V })).toBe(false);
    expect(needsPreparation({ plugins: [p('a', false)], kernelVersion: V }, { plugins: [p('a', false), p('b', false)], kernelVersion: V })).toBe(true);
    expect(needsPreparation({ plugins: [p('a', false)], kernelVersion: V }, { plugins: [p('a', false)], kernelVersion: '0.2.2-rc.2' })).toBe(true);
    expect(needsPreparation({ plugins: [], kernelVersion: V }, { plugins: [], kernelVersion: V })).toBe(false);
  });

  it('REQ-KER-011 重建触发条件', () => {
    const prev = { plugins: [p('a', true), p('b', false)], kernelVersion: V };
    expect(needsRebuild(prev, { plugins: [p('b', false)], kernelVersion: V })).toBe('executable-left'); // left / other version (other hash)
    expect(needsRebuild(prev, { plugins: [p('a', true), p('b', false)], kernelVersion: '0.2.2-rc.2' })).toBe('kernel-changed');
    expect(needsRebuild(prev, { plugins: [p('a', true), p('b', false)], kernelVersion: V }, ['verify-failed'])).toBe('verify-failed');
    expect(needsRebuild(prev, { plugins: [p('a', true), p('b', false)], kernelVersion: V }, ['mount-type-mismatch'])).toBe('mount-type-mismatch');
    // only adding, only switching local tools, a never-executable skill archive leaving: no rebuild
    expect(needsRebuild(prev, { plugins: [p('a', true), p('b', false), p('c', true)], kernelVersion: V })).toBeUndefined();
    expect(needsRebuild(prev, { plugins: [p('a', false), p('b', false)], kernelVersion: V })).toBeUndefined();
    expect(needsRebuild(prev, { plugins: [p('a', true)], kernelVersion: V })).toBeUndefined();
    expect(needsRebuild(undefined, { plugins: [], kernelVersion: V })).toBeUndefined();
  });

  it('REQ-KER-011 本地工具开启后关闭再卸载 skill 归档仍触发重建', () => {
    const skill = ref('s', { hasSkills: true });
    const on = nextPlugins([skill], true, undefined, false);
    const off = nextPlugins([skill], false, { plugins: on }, false);
    expect(needsRebuild({ plugins: off, kernelVersion: V }, { plugins: [], kernelVersion: V })).toBe('executable-left');
  });

  it('REQ-KER-011 行清单与期望完全相等才启动', () => {
    const base = [row('tool-bash'), row('web', false)];
    const exp = expectedRows(base, [ref('a')], V, 'personal');
    expect(compareRows(exp, exp)).toMatchObject({ equal: true, diff: { extra: 0, missing: 0, bundle: 0, enabled: 0 } });
    expect(compareRows([...exp, row('extra')], exp).diff).toMatchObject({ extra: 1 });
    expect(compareRows(exp.slice(1), exp).diff).toMatchObject({ missing: 1 });
    expect(compareRows(exp.map((r) => (r.id === 'fx-a' ? { ...r, bundle: '@other/x' } : r)), exp).diff).toMatchObject({ bundle: 1 });
    expect(compareRows(exp.map((r) => (r.id === 'web' ? { ...r, enabled: true } : r)), exp).diff).toMatchObject({ enabled: 1 });
    expect(compareRows(exp.map((r) => (r.id === 'web' ? { ...r, condition: '!!js x' } : r)), exp).equal).toBe(false);
    // reference rows can override a base row; a missing reference version throws reference-missing
    const changing = ref('c', { referenceRows: { [V]: { personal: [row('web', true)] } } });
    expect(expectedRows(base, [changing], V, 'personal').find((r) => r.id === 'web')!.enabled).toBe(true);
    expect(() => expectedRows(base, [ref('a')], '9.9.9', 'personal')).toThrow();
    expect(() => expectedRows(base, [ref('a', { referenceRows: { [V]: { prepareFails: true } } })], V, 'personal')).toThrow();
  });

  it('NFR-SEC-010 取得的包须可追溯到视图中的归档，差异写入准备记录', () => {
    const a = ref('a', { packages: [{ name: '@guling-fixture/a', version: '1.0.0', integrity: 'x', hasInstallScript: false }, { name: 'opt', version: '1.0.0', integrity: 'y', hasInstallScript: false }] });
    expect(checkServed([{ name: '@guling-fixture/a', version: '1.0.0' }], [a])).toEqual({ lockDiff: { notServed: ['opt@1.0.0'], count: 1 } });
    expect(checkServed([{ name: '@guling-fixture/a', version: '1.0.0' }, { name: 'stray', version: '1.0.0' }], [a]).failure).toBe('not-traceable');
    expect(checkServed([{ name: '@guling-fixture/a', version: '2.0.0' }], [a]).failure).toBe('not-traceable');
    const b = ref('b', { packages: [{ name: 'b', version: '1.0.0', integrity: 'z', hasInstallScript: true }] });
    expect(checkServed([{ name: 'b', version: '1.0.0' }], [b]).failure).toBe('build-not-approved');
  });

  it('NFR-SEC-010 取得的包按完整三元组判定安装脚本，须为已批准集合的子集', () => {
    const one = ref('a', { packages: [pk('root', 'r'), pk('native', 'n1', true)] });
    const served = [{ name: 'root', version: '1.0.0' }, { name: 'native', version: '1.0.0' }];
    expect(checkServed(served, [one], [adm('root', 'r', false), adm('native', 'n1', true)])).toMatchObject({ builds: [{ name: 'native', integrity: 'n1', hasInstallScript: true }] });
    // The approval is for another integrity value of the same name@version: not approved.
    expect(checkServed(served, [one], [adm('root', 'r', false), adm('native', 'n2', true)]).failure).toBe('build-not-approved');
    // Two archives with the same triple disagree on the install script: the union counts (one says yes).
    const quiet = ref('b', { packages: [pk('native', 'n1', false)] });
    expect(checkServed([{ name: 'native', version: '1.0.0' }], [quiet], undefined)).toEqual({ lockDiff: { notServed: [], count: 0 } });
    expect(checkServed([{ name: 'native', version: '1.0.0' }], [quiet, one], undefined).failure).toBe('build-not-approved');
    // Same name@version with two integrity values in the view: untraceable.
    const twin = ref('c', { packages: [pk('native', 'n2', true)] });
    expect(checkServed([{ name: 'native', version: '1.0.0' }], [one, twin], [adm('native', 'n1', true), adm('native', 'n2', true)]).failure).toBe('not-traceable');
  });

  it('NFR-SEC-010 执行构建的代中有任何取得的包不在公共注册表记录中即拒绝构建（准备：另一个归档带来的非公共包）', () => {
    const builder = ref('a', { packages: [pk('root', 'r'), pk('native', 'n1', true)] });
    const other = ref('b', { packages: [pk('private-dep', 'p')] });
    const served = [{ name: 'root', version: '1.0.0' }, { name: 'native', version: '1.0.0' }, { name: 'private-dep', version: '1.0.0' }];
    const rows = [adm('root', 'r', false), adm('native', 'n1', true), adm('private-dep', 'p', false, false)];
    expect(checkServed(served, [builder, other], rows).failure).toBe('build-closure-unverifiable');
    // Without a build in the generation the private package is fine.
    expect(checkServed([{ name: 'private-dep', version: '1.0.0' }], [other], []).failure).toBeUndefined();
  });
});

describe('REQ-KER-010 能力分支（规格 040 AC1）', () => {
  it('REQ-KER-010 不支持逐项只读的内核版本沿用基线，不支持 profile 准备时有效插件集非空即拒绝', () => {
    expect(compositionPolicyFor({ personalComposition: true, externalProfileDir: 'per-entry' }, true)).toBe('personal');
    expect(compositionPolicyFor({ personalComposition: true, externalProfileDir: 'per-entry' }, false)).toBe('personal-no-local-tools');
    expect(compositionPolicyFor({ personalComposition: true, externalProfileDir: 'none' }, true)).toBe('baseline');
    expect(compositionPolicyFor({ personalComposition: false, externalProfileDir: 'per-entry' }, true)).toBe('baseline');
    expect(() => assertPluginsSupported({ profilePreparation: 'none' }, [1])).toThrow(expect.objectContaining({ publicCode: 'plugins-unsupported' }));
    expect(() => assertPluginsSupported({ profilePreparation: 'none' }, [])).not.toThrow();
    expect(() => assertPluginsSupported({ profilePreparation: 'dsh-plugin-cli' }, [1])).not.toThrow();
  });
});
