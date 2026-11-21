// Spec 043 AC2 / AC4 / AC9 (core): the authoring route key, the host class without fallback, the L2 level cap, domain-only
// always, executor mode C, trial rows in the composition hash, and the authoring plugin set (no data plugins, no archive
// needing a build, trial items win over installs, every resolve re-checks the trial rows). Synthetic data only.
import { describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import {
  allowedExecutorReturnModes, AUTHORING_GULING_TOOLS, AuthoringPluginSet, authoringRouteKey, compositionHash, domainOnlyFor, hostClassOf, personalLevelCap, personalRouteKey,
  type AuthoringTrial, type EffectivePluginSetSource, type PluginArchiveRef,
} from '../src/index.ts';

const T = '00000000-0000-4000-8000-000000000001';
const M = '00000000-0000-4000-8000-000000000002';
const S = '00000000-0000-4000-8000-000000000003';
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const ref = (name: string, o: Partial<PluginArchiveRef> = {}): PluginArchiveRef => ({ sha256: (name.length.toString(16) + name).padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a'), label: name, root: { name, version: '1.0.0' }, executableStatic: true, hasSkills: false, skills: [], packages: [{ name, version: '1.0.0', integrity: `sha512-${'A'.repeat(86)}==`, hasInstallScript: false }], referenceRows: {}, ...o });

describe('规格 043 AC2 创作实例的路由与宿主类别', () => {
  it('REQ-SES-010 创作实例按（租户、成员、空间）路由且只放在非生产个人宿主上，不回退', () => {
    const k = authoringRouteKey({ tenantId: T, memberId: M, spaceId: S });
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(authoringRouteKey({ tenantId: T, memberId: M, spaceId: S })).toBe(k);
    expect(authoringRouteKey({ tenantId: T, memberId: S, spaceId: M })).not.toBe(k);
    // never the personal key of any purpose
    for (const purpose of ['clinical', 'qc_audit', 'research'] as const) expect(personalRouteKey({ tenantId: T, memberId: M, spaceId: S, purpose })).not.toBe(k);
    expect(hostClassOf('authoring')).toBe('personal-nonprod');
    expect(hostClassOf('personal')).toBe('personal');
    expect(() => hostClassOf('authoring-x')).toThrow();
  });
});

describe('规格 043 AC4 数据上限、出域与执行者', () => {
  it('REQ-PLG-005 创作会话的级别上限为 L2，恒为域内模型，执行者只有方式 C，缺省只有古灵非数据工具', () => {
    expect(personalLevelCap('L3', 'authoring')).toBe('L2');
    expect(personalLevelCap('L1', 'authoring')).toBe('L1');
    expect(domainOnlyFor('authoring', false)).toBe(true);
    expect(domainOnlyFor('personal', false)).toBe(false);
    for (const handedL3 of [true, false]) expect(allowedExecutorReturnModes('authoring', { handedL3, parentRouteDomainOnly: true, l3FreeTextToEgressParent: true })).toEqual(['C']);
    expect(AUTHORING_GULING_TOOLS).toEqual(['ask_user']);
  });

  it('REQ-PLG-005 组合哈希含试用行（排序），个人组合不变', () => {
    const base = { kernelVersion: '0.2.2-rc.1', profile, capabilityPolicy: 'authoring' as const, plugins: [], domainOnly: true, executableContent: true };
    const none = compositionHash(base);
    const a = compositionHash({ ...base, trials: [{ trialId: 'b', sha256: '1'.repeat(64), origin: 'draft' }, { trialId: 'a', sha256: '2'.repeat(64), origin: 'review' }] });
    const b = compositionHash({ ...base, trials: [{ trialId: 'a', sha256: '2'.repeat(64), origin: 'review' }, { trialId: 'b', sha256: '1'.repeat(64), origin: 'draft' }] });
    expect(a.equals(b)).toBe(true);
    expect(a.equals(none)).toBe(false);
    expect(compositionHash({ ...base, trials: [] }).equals(none)).toBe(true);
  });
});

const row = (id: string, bundle: string) => ({ id, bundle, enabled: true });

describe('规格 043 AC9 创作实例的有效插件集', () => {
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const installs = (set: PluginArchiveRef[]): EffectivePluginSetSource => ({ resolve: async () => set, rowDisables: async () => [] });
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const trialSource = (rows: AuthoringTrial[]) => {
    const removed: string[] = [];
    return { removed, src: { trials: async () => rows, remove: async (_t: string, _m: string, id: string) => void removed.push(id) } };
  };

  it('REQ-PLG-005 创作实例的有效插件集不含数据插件与需要构建的归档', async () => {
    const data = ref('@guling-x/data', { kind: 'data' });
    const build = ref('@guling-x/build', { packages: [{ name: '@guling-x/build', version: '1.0.0', integrity: `sha512-${'B'.repeat(86)}==`, hasInstallScript: true }] });
    const ok = ref('@guling-x/ok');
    const { src } = trialSource([]);
    const r = await new AuthoringPluginSet({ installs: installs([data, build, ok]), trials: src }).resolve(T, M, S, 'clinical', 'inst');
    expect(r.set.map((x) => x.root.name)).toEqual(['@guling-x/ok']);
    expect(r.excluded.map((x) => [x.name, x.reason]).toSorted()).toEqual([['@guling-x/build', 'build-required'], ['@guling-x/data', 'data']]);
  });

  it('REQ-PLG-005 试用项优先于同根包名的安装，resolve 复核试用行并删除不再可试用的项', async () => {
    const installed = ref('@guling-e2e/authored-echo', { sha256: 'c'.repeat(64) });
    const draft = ref('@guling-e2e/authored-echo', { sha256: 'd'.repeat(64) });
    const review = ref('@guling-x/review', { sha256: 'e'.repeat(64) });
    const foreign = ref('@guling-x/foreign', { sha256: 'f'.repeat(64) });
    const scripted = ref('@guling-x/scripted', { sha256: '1'.repeat(64), packages: [{ name: '@guling-x/scripted', version: '1.0.0', integrity: `sha512-${'C'.repeat(86)}==`, hasInstallScript: true }] });
    const { src, removed } = trialSource([
      { trialId: 't-draft', origin: 'draft', rootName: draft.root.name, sha256: draft.sha256, admissible: true, ref: draft, draftOwner: M },
      { trialId: 't-review', origin: 'review', rootName: review.root.name, sha256: review.sha256, admissible: false, ref: review },
      { trialId: 't-foreign', origin: 'draft', rootName: foreign.root.name, sha256: foreign.sha256, admissible: true, ref: foreign, draftOwner: S },
      { trialId: 't-scripted', origin: 'draft', rootName: scripted.root.name, sha256: scripted.sha256, admissible: true, ref: scripted, draftOwner: M },
    ]);
    const r = await new AuthoringPluginSet({ installs: installs([installed]), trials: src }).resolve(T, M, S, 'clinical', 'inst');
    expect(r.set.map((x) => [x.sha256.slice(0, 1), x.trial?.origin])).toEqual([['d', 'draft']]);
    expect(r.set[0]!.trial).toEqual({ origin: 'draft', trialId: 't-draft', draftOwner: M });
    expect(r.overridden).toEqual([{ sha256: installed.sha256, name: installed.root.name, byTrial: 't-draft' }]);
    expect(removed.toSorted()).toEqual(['t-foreign', 't-review', 't-scripted']);
  });

  it('REQ-PLG-005 数据插件的待审核版本不能作为审核试用项（安全审查 L1）', async () => {
    const dataReview = ref('@guling-x/data-review', { sha256: '2'.repeat(64), kind: 'data' });
    const { src, removed } = trialSource([{ trialId: 't-data', origin: 'review', rootName: dataReview.root.name, sha256: dataReview.sha256, admissible: true, ref: dataReview }]);
    const r = await new AuthoringPluginSet({ installs: installs([]), trials: src }).resolve(T, M, S, 'clinical', 'inst');
    expect(r.set).toEqual([]);
    expect(removed).toEqual(['t-data']);
  });

  it('REQ-PLG-005 没有该内核版本创作参考行的归档不进入创作实例且显示为参考行缺失，从不借用个人参考行（规格 045 安全审查 M1）', async () => {
    const withRows = ref('@guling-x/with', { sha256: '3'.repeat(64), referenceRows: { k1: { personal: [row('w', '@guling-x/with')], 'personal-no-local-tools': [row('w', '@guling-x/with')], authoring: [row('w', '@guling-x/with')] } } });
    const personalOnly = ref('@guling-x/personal-only', { sha256: '4'.repeat(64), referenceRows: { k1: { personal: [row('p', '@guling-x/personal-only')], 'personal-no-local-tools': [row('p', '@guling-x/personal-only')] } } });
    const failsPrep = ref('@guling-x/fails', { sha256: '5'.repeat(64), referenceRows: { k1: { authoring: [row('f', '@guling-x/fails')], prepareFails: true } as never } });
    const reviewNoRows = ref('@guling-x/review-norows', { sha256: '6'.repeat(64), referenceRows: { k1: { personal: [] } } });
    const draft = ref('@guling-x/draft', { sha256: '7'.repeat(64) });
    const { src, removed } = trialSource([
      { trialId: 't-review-norows', origin: 'review', rootName: reviewNoRows.root.name, sha256: reviewNoRows.sha256, admissible: true, ref: reviewNoRows },
      // drafts never have reference rows (their new rows are judged as observed rows)
      { trialId: 't-draft', origin: 'draft', rootName: draft.root.name, sha256: draft.sha256, admissible: true, ref: draft, draftOwner: M },
    ]);
    const r = await new AuthoringPluginSet({ installs: installs([withRows, personalOnly, failsPrep]), trials: src }).resolve(T, M, S, 'clinical', 'inst', 'k1');
    expect(r.set.map((x) => x.root.name).toSorted()).toEqual(['@guling-x/draft', '@guling-x/with']);
    expect(r.excluded.map((x) => [x.name, x.reason]).toSorted()).toEqual([['@guling-x/fails', 'reference-missing'], ['@guling-x/personal-only', 'reference-missing']]);
    expect(removed).toEqual(['t-review-norows']);
    // another kernel version (no rows at all) excludes every market archive
    const other = await new AuthoringPluginSet({ installs: installs([withRows]), trials: trialSource([]).src }).resolve(T, M, S, 'clinical', 'inst', 'k2');
    expect(other.set).toEqual([]);
    expect(other.excluded).toEqual([{ sha256: withRows.sha256, name: withRows.root.name, reason: 'reference-missing' }]);
  });

  it('REQ-PLG-005 来源出错不是空集', async () => {
    const failing: EffectivePluginSetSource = { resolve: async () => { throw new Error('db down'); }, rowDisables: async () => [] };
    await expect(new AuthoringPluginSet({ installs: failing, trials: trialSource([]).src }).resolve(T, M, S, 'clinical', 'inst')).rejects.toMatchObject({ publicCode: 'plugin-set-unavailable' });
  });
});
