// Spec 043 AC9 (core): drafts have no reference rows; observed rows only under the four conditions; the rebuild exemption for
// the member's own draft under conditions 1–4 (each with a counter-example); review taint only from the compositions;
// authoring generations never build (any served install script fails `authoring-build-unsupported`, and the pipeline never
// calls the host's build). Synthetic data only.
import { describe, expect, it } from 'vitest';
import type { KernelRow } from '@guling/kernel-port';
import { checkServed, compareRows, expectedRows, needsRebuild, nextPlugins, PreparationPipeline, restrictedRowsOf, restrictedVerdict, reviewTaintedOf, type AuthoringRebuildContext, type PluginArchiveRef, type PreparedPlugin } from '../src/index.ts';

const M = 'member-1';
const integrity = (c: string) => `sha512-${c.repeat(86)}==`;
const ref = (name: string, sha: string, o: Partial<PluginArchiveRef> = {}): PluginArchiveRef => ({ sha256: sha.repeat(64).slice(0, 64), label: name, root: { name, version: '1.0.0' }, executableStatic: true, hasSkills: false, skills: [], packages: [{ name, version: '1.0.0', integrity: integrity('A'), hasInstallScript: false }], referenceRows: { v: { authoring: [{ id: `${name}-row`, bundle: name, enabled: true }] } }, ...o });
const draftRef = (name: string, sha: string, owner = M) => ref(name, sha, { referenceRows: {}, trial: { origin: 'draft', trialId: `t-${sha}`, draftOwner: owner } });
const base: KernelRow[] = [{ id: 'tool-bash', bundle: '@deepseek-ai/dsh-base', enabled: true }, { id: 'tool-web', bundle: '@deepseek-ai/dsh-base', enabled: false }];
const mandatory = (id: string) => /^tool-web$|^web(-|$)|deepseek|plugin-market|^tool-cordis$/.test(id);

describe('规格 043 AC9 草稿的期望行与观察行', () => {
  it('REQ-PLG-005 观察行只接受草稿根包的新 id，重复 id、双重归属与强制禁用类别即核对失败', () => {
    const d = draftRef('@guling-e2e/authored-echo', 'd');
    const expected = expectedRows(base, [d], 'v', 'authoring');
    expect(expected).toEqual(base); // a draft contributes no reference rows
    const drafts = { roots: new Set([d.root.name]), mandatoryDisabled: mandatory };
    // 1. a fresh id owned by the draft root: observed
    const ok = compareRows([...base, { id: 'authored-echo-tool', bundle: d.root.name, enabled: true }], expected, drafts);
    expect(ok).toMatchObject({ equal: true, draftRowRejected: false, observed: { [d.root.name]: ['authored-echo-tool'] } });
    // 2. owned by another bundle: not observed (row mismatch)
    expect(compareRows([...base, { id: 'x-row', bundle: '@guling-x/other', enabled: true }], expected, drafts)).toMatchObject({ equal: false, draftRowRejected: false });
    // 3. a duplicate id (the draft inserted an id that exists): rejected
    expect(compareRows([...base, { id: 'tool-bash', bundle: d.root.name, enabled: true }], expected, drafts)).toMatchObject({ equal: false, draftRowRejected: true });
    expect(compareRows([...base, { id: 'n', bundle: d.root.name, enabled: true }, { id: 'n', bundle: d.root.name, enabled: true }], expected, drafts)).toMatchObject({ equal: false, draftRowRejected: true });
    // 4. a mandatory-disabled category: only when disabled
    expect(compareRows([...base, { id: 'web-fetch-x', bundle: d.root.name, enabled: true }], expected, drafts)).toMatchObject({ equal: false, draftRowRejected: true });
    expect(compareRows([...base, { id: 'web-fetch-x', bundle: d.root.name, enabled: false }], expected, drafts)).toMatchObject({ equal: true });
    // a draft re-enabling a base row ("patched" form) changes an expected row: mismatch
    expect(compareRows([base[0]!, { ...base[1]!, enabled: true }], expected, drafts).equal).toBe(false);
    // without drafts nothing is observed
    expect(compareRows([...base, { id: 'authored-echo-tool', bundle: d.root.name, enabled: true }], expected)).toMatchObject({ equal: false, observed: {} });
  });
});

describe('规格 043 AC9 本人草稿的重建豁免', () => {
  const d = draftRef('@guling-e2e/authored-echo', 'd');
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const prevOf = (plugins: PreparedPlugin[], reviewTainted = false) => ({ plugins, kernelVersion: 'v', memberDisabledRows: [], reviewTainted });
  const prepared = nextPlugins([d], true, undefined, false);
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const ctx = (o: Partial<AuthoringRebuildContext> = {}): AuthoringRebuildContext => ({ instanceClass: 'authoring', memberId: M, marketShas: new Set(), securityShas: new Set(), ...o });
  const next = { plugins: [], kernelVersion: 'v' };

  it('REQ-PLG-005 草稿按可执行处理并带试用行与所有者', () => {
    expect(prepared[0]).toMatchObject({ executable: true, origin: 'draft', trialId: 't-d', draftOwner: M });
  });

  it('REQ-PLG-005 本人草稿豁免按试用行判定，与市场或审核项同杂凑时不豁免（条件 1）', () => {
    expect(needsRebuild(prevOf(prepared), next, [], ctx())).toBeUndefined();
    expect(needsRebuild(prevOf(prepared), next, [], ctx({ marketShas: new Set([d.sha256]) }))).toBe('executable-left');
    expect(needsRebuild(prevOf(prepared), next, [], ctx({ memberId: 'someone-else' }))).toBe('executable-left');
    // no trial row (an installed archive with the same hash), or a review item: not exempt
    expect(needsRebuild(prevOf([{ ...prepared[0]!, origin: undefined, trialId: undefined }]), next, [], ctx())).toBe('executable-left');
    expect(needsRebuild(prevOf([{ ...prepared[0]!, origin: 'review' }]), next, [], ctx())).toBe('executable-left');
  });

  it('REQ-PLG-005 撤回与安全决定导致的离开不豁免（条件 2）', () => {
    expect(needsRebuild(prevOf(prepared), next, [], ctx({ securityShas: new Set([d.sha256]) }))).toBe('executable-left');
    expect(needsRebuild(prevOf(prepared), next, ['archive-inadmissible'], ctx())).toBe('archive-inadmissible');
  });

  it('REQ-PLG-005 装入过审核项的实例在下次重建前不豁免（条件 3）', () => {
    expect(needsRebuild(prevOf(prepared, true), next, [], ctx())).toBe('executable-left');
  });

  it('REQ-PLG-005 审核项仍在时的重建之后的代仍被污染（条件 3）', () => {
    const review = nextPlugins([ref('@guling-x/rv', 'e', { trial: { origin: 'review', trialId: 't-e' } })], true, undefined, false);
    expect(reviewTaintedOf(undefined, review, false)).toBe(true);
    // a rebuild while the review item is still in the set: still tainted
    expect(reviewTaintedOf({ reviewTainted: true }, review, true)).toBe(true);
    // the item gone, no rebuild in between: still tainted
    expect(reviewTaintedOf({ reviewTainted: true }, prepared, false)).toBe(true);
    // the item gone and a rebuild in between: clean
    expect(reviewTaintedOf({ reviewTainted: true }, prepared, true)).toBe(false);
    expect(reviewTaintedOf(undefined, prepared, false)).toBe(false);
  });

  it('REQ-PLG-005 豁免只适用于创作实例（条件 4）', () => {
    expect(needsRebuild(prevOf(prepared), next, [], ctx({ instanceClass: 'personal' }))).toBe('executable-left');
    expect(needsRebuild(prevOf(prepared), next, [])).toBe('executable-left');
    // explicit reasons still win
    expect(needsRebuild(prevOf(prepared), next, ['member-reset'], ctx())).toBe('member-reset');
    expect(needsRebuild(prevOf(prepared), next, ['draft-row-rejected'], ctx())).toBe('draft-row-rejected');
  });
});

describe('规格 043 AC9 创作实例的代从不执行批准构建', () => {
  it('REQ-PLG-005 创作实例的代从不执行批准构建，含草稿的代不会构建', () => {
    const scripted = ref('@guling-x/build', '9', { packages: [{ name: '@guling-x/build', version: '1.0.0', integrity: integrity('Z'), hasInstallScript: true }] });
    const admission = [{ name: '@guling-x/build', version: '1.0.0', integrity: integrity('Z'), approved: true, publicRecord: true }];
    // a personal generation with an approval builds
    expect(checkServed([{ name: '@guling-x/build', version: '1.0.0' }], [scripted], admission).builds).toHaveLength(1);
    // an authoring generation never does, approval or not
    expect(checkServed([{ name: '@guling-x/build', version: '1.0.0' }], [scripted], admission, { noBuilds: true })).toMatchObject({ failure: 'authoring-build-unsupported' });
    expect(checkServed([{ name: '@guling-x/build', version: '1.0.0' }], [scripted], undefined, { noBuilds: true })).toMatchObject({ failure: 'authoring-build-unsupported' });
    // nothing scripted served: fine
    expect(checkServed([], [scripted], undefined, { noBuilds: true }).failure).toBeUndefined();
  });
});

describe('规格 049 AC4 重建豁免的市场事实（core）', () => {
  it('REQ-PLG-005 重建豁免的市场事实包含任何状态的平台版本与审核试用行的杂凑', async () => {
    const d = draftRef('@guling-e2e/authored-echo', 'd');
    const platformPending = ref('@guling-e2e/platform-review-echo', 'e', { trial: { origin: 'review', trialId: 't-e', reviewSource: 'platform' } });
    const prevPlugins = nextPlugins([d, platformPending], true, undefined, false);
    const prev = { plugins: prevPlugins, kernelVersion: 'v', memberDisabledRows: [], reviewTainted: false } as never;
    const logs: Record<string, unknown>[] = [];
    const pipeline = new PreparationPipeline({ hosts: {} as never, store: {} as never, audit: { record: () => undefined }, clock: { now: () => new Date() }, log: (e) => void logs.push(e) });
    const context = (facts: (shas: string[]) => Promise<{ market: ReadonlySet<string>; security: ReadonlySet<string> }>) =>
      (pipeline as unknown as { authoringContext(i: unknown, p: unknown): Promise<AuthoringRebuildContext> }).authoringContext({ tenantId: 't', instanceId: 'pa-1', policy: 'authoring', set: [], authoring: { memberId: M, facts } }, prev);
    const asked: string[][] = [];
    // the facts (market_platform_exemption_shas): the draft's hash equals a platform version (any state) or a review trial row
    const hit = await context(async (shas) => (asked.push(shas), { market: new Set([d.sha256]), security: new Set() }));
    expect(asked[0]!.toSorted()).toEqual([d.sha256, platformPending.sha256].toSorted());
    expect(needsRebuild(prev, { plugins: [], kernelVersion: 'v' }, [], hit)).toBe('executable-left');
    // no hit: the member's own draft leaving is exempt (the platform review item still forbids it: it is a review item)
    const none = await context(async () => ({ market: new Set(), security: new Set() }));
    expect(needsRebuild({ plugins: nextPlugins([d], true, undefined, false), kernelVersion: 'v', memberDisabledRows: [], reviewTainted: false }, { plugins: [], kernelVersion: 'v' }, [], none)).toBeUndefined();
    expect(needsRebuild(prev, { plugins: [], kernelVersion: 'v' }, [], none)).toBe('executable-left');
    // the facts cannot be read: every leaving hash counts as hit (no exemption), and it is logged
    const failed = await context(async () => {
      throw new Error('db down');
    });
    expect([...failed.securityShas].toSorted()).toEqual([d.sha256, platformPending.sha256].toSorted());
    expect(needsRebuild({ plugins: nextPlugins([d], true, undefined, false), kernelVersion: 'v', memberDisabledRows: [], reviewTainted: false }, { plugins: [], kernelVersion: 'v' }, [], failed)).toBe('executable-left');
    expect(logs).toEqual(expect.arrayContaining([expect.objectContaining({ event: 'profile.authoring-facts-unavailable' })]));
  });
});


describe('规格 050 草稿行加载的包', () => {
  it('REQ-PLG-005 草稿行加载受限内核包时核对为 draft-row-rejected', () => {
    const d = draftRef('@guling-e2e/authored-echo', 'd');
    const a = ref('@guling-x/installed', 'a');
    const rows: KernelRow[] = [...base, { id: 'draft-web-row', bundle: d.root.name, enabled: true }, { id: 'draft-todo-row', bundle: d.root.name, enabled: false }, { id: 'a-row', bundle: a.root.name, enabled: true }];
    const roots = new Set([d.root.name]);
    // Only draft rows restricted (enabled or not): the draft verdict (spec 043 rebuild and hint).
    expect(restrictedVerdict(['draft-todo-row', 'draft-web-row'], rows, roots)).toBe('draft-row-rejected');
    // Any non-draft restricted row wins; an unknown id counts as non-draft; none → no verdict.
    expect(restrictedVerdict(['a-row', 'draft-web-row'], rows, roots)).toBe('kernel-package-row');
    expect(restrictedVerdict(['ghost'], rows, roots)).toBe('kernel-package-row');
    expect(restrictedVerdict([], rows, roots)).toBeUndefined();
    // Security review L2: with drafts, rows of a base section (no owning archive) count with the draft rows.
    const withBase: KernelRow[] = [...rows, { id: 'tool-sub', bundle: '@deepseek-ai/dsh-base', enabled: true }];
    expect(restrictedVerdict(['draft-web-row', 'tool-sub'], withBase, roots, new Set([d.root.name, a.root.name]))).toBe('draft-row-rejected');
    expect(restrictedVerdict(['a-row', 'tool-sub'], withBase, roots, new Set([d.root.name, a.root.name]))).toBe('kernel-package-row');
    expect(restrictedVerdict(['tool-sub'], withBase, new Set(), new Set([a.root.name]))).toBe('kernel-package-row');
    // The kernel's check is consulted with the composition's own packages; without it nothing is judged (`checked: false`).
    const seen: unknown[] = [];
    const prep = { restrictedPluginRows: (t: string, p: string, own: ReadonlySet<string>) => (seen.push([t, p, [...own]]), ['draft-web-row']) } as never;
    expect(restrictedRowsOf(prep, 'dump', 'authoring', new Set([d.root.name]))).toEqual({ rows: ['draft-web-row'], checked: true });
    expect(seen).toEqual([['dump', 'authoring', [d.root.name]]]);
    expect(restrictedRowsOf({} as never, 'dump', 'authoring', new Set())).toEqual({ rows: [], checked: false });
  });
});
