// Spec 041 T004 (AC15): the effective set from install records — merge, narrowest scope, narrowing records, opening,
// blocked / revoked versions and revocation lists, kernel compatibility (undefined = incompatible except fixtures).
import { describe, expect, it } from 'vitest';
import { compatibleWith, effectiveInstalls, type InstallRow, type PluginArchiveRef, type VersionInfo } from '../src/index.ts';

const ref = (sha: string, o: Partial<PluginArchiveRef> = {}): PluginArchiveRef => ({ sha256: sha, label: sha, root: { name: 'p', version: '1.0.0' }, executableStatic: false, hasSkills: false, skills: [], packages: [], referenceRows: {}, kernelVersions: ['k1'], ...o });
const ver = (id: string, sha: string, o: Partial<VersionInfo> = {}): VersionInfo => ({ source: 'tenant', versionId: id, entryId: `e-${id}`, entryTitle: id, state: 'published', opened: true, blocked: false, ref: ref(sha), ...o });
let n = 0;
const inst = (o: Partial<InstallRow>): InstallRow => ({ id: `i${++n}`, kind: 'install', scope: 'tenant', spaceId: null, memberId: null, source: 'tenant', entryId: 'e', packageName: 'pkg-a', versionId: 'v1', sha256: 'a'.repeat(64), ...o });
const M = 'm1';
const S = 's1';
const versions = new Map([
  ['v1', ver('v1', 'a'.repeat(64))],
  ['v2', ver('v2', 'b'.repeat(64))],
  ['v3', ver('v3', 'c'.repeat(64))],
]);
const run = (installs: InstallRow[], o: { allow?: boolean; revoked?: string[]; versions?: Map<string, VersionInfo> } = {}) =>
  effectiveInstalls({ installs, versions: o.versions ?? versions, revokedShas: new Set(o.revoked ?? []), memberId: M, spaceId: S, allowMemberInstalls: o.allow ?? true });
const shas = (r: ReturnType<typeof run>) => r.effective.map((e) => e.version.ref.sha256[0]);

describe('有效插件集', () => {
  it('REQ-PLG-003 有效插件集按范围合并、收窄并取最窄范围的版本', () => {
    const tenant = inst({ scope: 'tenant', versionId: 'v1', sha256: 'a'.repeat(64) });
    const space = inst({ scope: 'space', spaceId: S, versionId: 'v2', sha256: 'b'.repeat(64) });
    const member = inst({ scope: 'member', memberId: M, versionId: 'v3', sha256: 'c'.repeat(64) });
    expect(shas(run([tenant]))).toEqual(['a']);
    expect(shas(run([tenant, space]))).toEqual(['b']);
    expect(shas(run([tenant, space, member]))).toEqual(['c']);
    expect(run([tenant, space, member]).overridden.map((x) => x.reason)).toEqual(['narrower-scope', 'narrower-scope']);
    // Other space and other member do not apply.
    expect(shas(run([inst({ scope: 'space', spaceId: 'other', versionId: 'v2', sha256: 'b'.repeat(64) })]))).toEqual([]);
    expect(shas(run([inst({ scope: 'member', memberId: 'other', versionId: 'v3', sha256: 'c'.repeat(64) })]))).toEqual([]);
    // Member installs only when the space allows them.
    expect(shas(run([tenant, member], { allow: false }))).toEqual(['a']);
    expect(run([member], { allow: false }).overridden[0]!.reason).toBe('member-installs-off');
    // Different package names union.
    expect(shas(run([tenant, inst({ scope: 'space', spaceId: S, packageName: 'pkg-b', versionId: 'v2', sha256: 'b'.repeat(64) })]))).toEqual(['a', 'b']);
    // Narrowing: a space disable or a member disable removes the name whatever the scope.
    for (const d of [inst({ kind: 'disable', scope: 'space', spaceId: S, source: null, entryId: null, versionId: null, sha256: null }), inst({ kind: 'disable', scope: 'member', memberId: M, source: null, entryId: null, versionId: null, sha256: null })]) {
      const r = run([tenant, member, d]);
      expect(shas(r)).toEqual([]);
      expect(r.disabled).toEqual([d]);
    }
    expect(shas(run([tenant, inst({ kind: 'disable', scope: 'space', spaceId: 'other', source: null, entryId: null, versionId: null, sha256: null })]))).toEqual(['a']);
  });

  it('REQ-PLG-003 关闭开放后该条目的安装不进入有效插件集；blocked、revoked 与不可用版本同样不进入', () => {
    const tenant = inst({});
    const r = (v: Partial<VersionInfo>) => run([tenant], { versions: new Map([['v1', ver('v1', 'a'.repeat(64), v)]]) });
    expect(r({ opened: false }).overridden[0]!.reason).toBe('not-opened');
    expect(r({ blocked: true }).overridden[0]!.reason).toBe('blocked');
    expect(r({ state: 'revoked' }).overridden[0]!.reason).toBe('revoked');
    expect(r({ state: 'pending-review' }).overridden[0]!.reason).toBe('unavailable');
    expect(shas(r({ state: 'withdrawn' }))).toEqual(['a']);
    expect(shas(run([tenant], { versions: new Map() }))).toEqual([]);
    // The install row pins a hash: a version row with another hash is unavailable.
    expect(run([inst({ sha256: 'f'.repeat(64) })]).overridden[0]!.reason).toBe('unavailable');
  });

  it('REQ-PLG-003 撤回清单中的杂凑不进入有效插件集', () => {
    const r = run([inst({})], { revoked: ['a'.repeat(64)] });
    expect(r.effective).toEqual([]);
    expect(r.overridden[0]!.reason).toBe('revoked');
  });

  it('REQ-PLG-003 与实例内核版本不兼容或未声明内核版本的市场版本不进入有效插件集', () => {
    const set = [ref('a', { kernelVersions: ['k1'] }), ref('b', { kernelVersions: ['k2'] }), ref('c', { kernelVersions: undefined }), ref('d', { kernelVersions: undefined, fixture: true })];
    expect(compatibleWith(set, 'k1', { fixturesExempt: false }).map((r) => r.sha256)).toEqual(['a']);
    expect(compatibleWith(set, 'k1', { fixturesExempt: true }).map((r) => r.sha256)).toEqual(['a', 'd']);
    expect(compatibleWith(set, 'k2', { fixturesExempt: true }).map((r) => r.sha256)).toEqual(['b', 'd']);
  });

  it('REQ-PLG-005 创作实例中本人草稿（无参考准备）不按内核版本过滤，审核项仍按入库的内核版本', () => {
    const draft = { ...ref('e', { kernelVersions: undefined }), trial: { origin: 'draft' as const, trialId: 't1' } };
    const review = { ...ref('f', { kernelVersions: undefined }), trial: { origin: 'review' as const, trialId: 't2' } };
    expect(compatibleWith([draft, review], 'k1', { fixturesExempt: false }).map((r) => r.sha256)).toEqual(['e']);
  });
});
