// Spec 040 design 3.4: the preparation pipeline with an in-memory host and record store. Host-side facts only.
import { describe, expect, it } from 'vitest';
import type { KernelAdapter, KernelRow, ProfilePreparation } from '@guling/kernel-port';
import { PersonalHostError, PreparationPipeline, type PersonalHosts, type PipelineInput, type PluginArchiveRef, type PreparationRecord, type PreparationStore, type PrepareResult } from '../src/index.ts';

const V = '0.2.2-rc.1';
const base: KernelRow[] = [{ id: 'tool-bash', bundle: '@deepseek-ai/dsh-base', enabled: true }];
const ref = (n: string, o: Partial<PluginArchiveRef> = {}): PluginArchiveRef => ({
  sha256: n.repeat(64).slice(0, 64), label: n, root: { name: `@guling-fixture/${n}`, version: '1.0.0' }, executableStatic: true, hasSkills: false, skills: [],
  packages: [{ name: `@guling-fixture/${n}`, version: '1.0.0', integrity: 'x', hasInstallScript: false }],
  referenceRows: { [V]: { personal: [{ id: `fx-${n}`, bundle: `@guling-fixture/${n}`, enabled: true }] } }, ...o,
});
const dump = (rows: KernelRow[]) => JSON.stringify(rows);
const prep: ProfilePreparation = {
  addCommand: (p) => ({ entry: 'dsh', args: ['plugin', 'add', `${p.name}@${p.version}`] }),
  bootstrapCommand: () => ({ entry: 'dsh', args: ['--dump-config'] }),
  verifyCommand: (paths) => ({ entry: 'dsh', args: [...paths, '--dump-config'] }),
  buildCommand: (pkgs) => ({ entry: 'builder', args: pkgs.map((p) => `${p.name}@${p.version}`) }),
  engineIncompatible: () => false,
  layout: { profileDir: 'profiles/acp', readOnlyEntries: [{ name: 'package.json', kind: 'file' }, { name: 'node_modules', kind: 'dir' }], emptyProfileEntries: ['package.json'], homePatch: 'cordis.patch.yml' },
  skillRoots: { dshHome: 'skills', agentsHome: 'skills' },
  parseRowList: (s) => JSON.parse(s) as KernelRow[],
  baseRows: () => base.map((r) => ({ ...r })),
  mandatoryDisabledRow: (id) => id.startsWith('web'),
};
const adapter = { profilePreparation: prep } as unknown as KernelAdapter;

function rig(o: { auditFails?: string; prepareThrows?: Error; prepareExit?: number[]; verifyRows?: (gen: number) => KernelRow[]; served?: { name: string; version: string }[]; report?: string; buildOk?: boolean[]; admission?: () => Promise<{ name: string; version: string; integrity: string; approved: boolean; publicRecord: boolean }[]>; admissible?: (gen: number) => Promise<boolean> } = {}) {
  const records: PreparationRecord[] = [];
  const calls: string[] = [];
  const exits = [...(o.prepareExit ?? [])];
  const builds = [...(o.buildOk ?? [])];
  let generationSeen = 0;
  const hosts = {
    prepare: async (_h: string, _i: string, r: { generation: number; runs: unknown[]; view: string[] }): Promise<PrepareResult> => {
      calls.push(`prepare:g${r.generation}:${r.runs.length}:${r.view.length}`);
      generationSeen = r.generation;
      if (o.prepareThrows !== undefined) throw o.prepareThrows;
      // The sandbox's own report claims success even when the exit code says otherwise: never trusted.
      return { exit: exits.shift() ?? 0, ms: 5, served: o.served ?? [], present: ['package.json', 'node_modules'], report: o.report ?? 'all good' };
    },
    verify: async (_h: string, _i: string, r: { generation: number }) => {
      calls.push(`verify:g${r.generation}`);
      return { code: 0, stdout: dump(o.verifyRows?.(r.generation) ?? []), ms: 3 };
    },
    rebuild: async () => void calls.push('rebuild'),
    build: async (_h: string, _i: string, r: { generation: number; exec: { args: string[] } }) => {
      calls.push(`build:g${r.generation}:${r.exec.args.join(',')}`);
      if (builds.shift() === false) throw new PersonalHostError('invalid', 'build: HTTP 422 build-failed', 'build-failed');
      return { ms: 1 };
    },
    workspaceOp: async (_h: string, _i: string, op: string) => (calls.push(`ws:${op}`), { dir: '.guling-quarantine-x', moved: 2, gitConfigs: 1, removedKeys: 3, fallbackDirs: 0 }),
  } as unknown as PersonalHosts;
  const store: PreparationStore = {
    insert: async (r) => void records.push({ ...r, outcome: 'preparing', failureCode: null, finishedAt: null, durationMs: null, quarantine: null }),
    finish: async (_t, id, patch) => {
      const r = records.find((x) => x.id === id)!;
      if (r.outcome !== 'preparing') throw new Error('final');
      Object.assign(r, { outcome: patch.outcome, failureCode: patch.failureCode ?? null, finishedAt: new Date(), durationMs: patch.durationMs, builds: patch.builds ?? null });
    },
    latestOk: async () => records.filter((r) => r.outcome === 'ok').at(-1),
    latest: async () => records.at(-1),
    maxGeneration: async () => Math.max(0, ...records.map((r) => r.generation)),
    attemptsOf: async (_t, _i, g) => records.filter((r) => r.generation === g).length,
    setInstanceProfile: async (_t, _i, g, policy, exec) => void profiles.push({ g, policy, exec }),
    interruptSessions: async () => ['s1'],
    prune: async () => undefined,
  };
  const audits: string[] = [];
  const profiles: { g: number; policy: string; exec: boolean }[] = [];
  const pipeline = new PreparationPipeline({ hosts, store, audit: { record: (e) => { if (e.type === o.auditFails) throw new Error('audit down'); audits.push(e.type); } }, clock: { now: () => new Date() }, ...(o.admission ? { buildAdmission: o.admission } : {}), ...(o.admissible ? { admissible: async (_t: string, _i: string, g: number) => o.admissible!(g) } : {}) });
  const run = (set: PluginArchiveRef[], extra: Partial<PipelineInput> = {}) =>
    pipeline.run({ tenantId: 't', instanceId: 'pi-x', hostId: 'h', allocation: { spaceId: 's', memberId: 'm', purpose: 'research', quotaMiB: 256 }, kernelVersion: V, policy: 'personal', set, localTools: true, compositionHash: Buffer.alloc(32), adapter, env: {}, profileFiles: [{ name: 'p.json', content: '[]' }], deadline: Date.now() + 60_000, ...extra });
  return { records, calls, audits, profiles, run, generation: () => generationSeen };
}
const rowsFor = (set: PluginArchiveRef[]) => [...base, ...set.map((r) => ({ id: `fx-${r.label}`, bundle: r.root.name, enabled: true }))];

describe('REQ-KER-011 准备流水线（规格 040 设计 3.4）', () => {
  it('REQ-KER-011 宿主的放置错误（重启后失去固定、预算）原样抛出、记录为 host-error，不当作插件失败', async () => {
    const r = rig({ prepareThrows: new PersonalHostError('conflict', 'prepare: HTTP 409 host-pinned-elsewhere', 'host-pinned-elsewhere') });
    await expect(r.run([])).rejects.toMatchObject({ name: 'PersonalHostError', reason: 'host-pinned-elsewhere' });
    expect(r.calls).toEqual(['prepare:g1:1:0']);
    expect(r.records).toHaveLength(1);
    expect(r.records[0]).toMatchObject({ outcome: 'failed', failureCode: 'host-error' });
    expect(r.audits).not.toContain('profile.preparation-failed');
  });

  it('REQ-KER-011 先写 preparing 记录；空插件集运行 bootstrap；成功后记录为 ok', async () => {
    const r = rig({ verifyRows: () => rowsFor([]) });
    const out = await r.run([]);
    expect(r.calls).toEqual(['prepare:g1:1:0', 'verify:g1']);
    expect(r.records).toHaveLength(1);
    expect(r.records[0]).toMatchObject({ generation: 1, attempt: 1, outcome: 'ok' });
    expect(out.profile).toMatchObject({ generation: 1, present: ['package.json', 'node_modules'], homePatch: 'cordis.patch.yml' });
    expect(r.audits).toContain('profile.prepared');
  });

  it('REQ-KER-011 准备命令失败即丢弃这一代并从空重新准备', async () => {
    const set = [ref('a')];
    const r = rig({ prepareExit: [1, 0], verifyRows: () => rowsFor(set) });
    await r.run(set);
    expect(r.calls).toEqual(['prepare:g1:1:1', 'prepare:g1:1:1', 'verify:g1']);
    expect(r.records.map((x) => [x.generation, x.attempt, x.outcome])).toEqual([[1, 1, 'failed'], [1, 2, 'ok']]);
    const twice = rig({ prepareExit: [1, 1] });
    await expect(twice.run(set)).rejects.toMatchObject({ publicCode: 'profile-preparation-failed', failureCode: 'prepare-failed' });
    expect(twice.audits).toContain('profile.preparation-failed');
  });

  it('REQ-KER-011 准备判定只依据宿主侧事实', async () => {
    const r = rig({ prepareExit: [3, 3], report: 'PREPARED OK (forged by the sandbox)' });
    await expect(r.run([ref('a')])).rejects.toMatchObject({ failureCode: 'prepare-failed' });
    // served packages outside the view refuse, whatever the report says
    const s = rig({ served: [{ name: 'stray', version: '1.0.0' }], report: 'ok' });
    await expect(s.run([ref('a')])).rejects.toMatchObject({ failureCode: 'not-traceable' });
    expect(s.records.at(-1)!.outcome).toBe('refused');
    const b = rig({ served: [{ name: 'b', version: '1.0.0' }] });
    await expect(b.run([ref('b', { packages: [{ name: 'b', version: '1.0.0', integrity: 'x', hasInstallScript: true }] })])).rejects.toMatchObject({ failureCode: 'build-not-approved' });
  });

  it('REQ-KER-011 核对失败即重建后重新准备，仍失败则不启动', async () => {
    const set = [ref('a')];
    const r = rig({ verifyRows: (g) => (g === 1 ? [...rowsFor(set), { id: 'smuggled', bundle: '@x/y', enabled: true }] : rowsFor(set)) });
    const out = await r.run(set);
    expect(r.calls).toEqual(['prepare:g1:1:1', 'verify:g1', 'rebuild', 'ws:quarantine', 'prepare:g2:1:1', 'verify:g2']);
    expect(out.rebuilt).toBe('verify-failed');
    // attempt restarts at 1 after a rebuild (new generation)
    expect(r.records.map((x) => [x.generation, x.attempt, x.outcome, x.rebuildReason])).toEqual([[1, 1, 'failed', null], [2, 1, 'ok', 'verify-failed']]);
    expect(r.audits).toEqual(expect.arrayContaining(['instance.rebuilt', 'workspace.quarantined']));
    const always = rig({ verifyRows: () => [] });
    await expect(always.run(set)).rejects.toMatchObject({ failureCode: 'row-mismatch' });
  });

  it('REQ-KER-011 只核对时记录当前代号的下一个尝试；可执行归档离开即重建', async () => {
    const a = ref('a');
    const b = ref('b', { executableStatic: false });
    const r = rig({ verifyRows: (g) => (g === 1 ? rowsFor([a, b]) : rowsFor([b])) });
    await r.run([a, b]);
    // same set, other policy: verify only, same generation, next attempt
    await r.run([a, b], { policy: 'personal' });
    expect(r.records.map((x) => [x.generation, x.attempt])).toEqual([[1, 1], [1, 2]]);
    expect(r.calls.filter((c) => c.startsWith('prepare'))).toHaveLength(1);
    // the executable archive leaves: rebuild, quarantine, new generation
    const out = await r.run([b]);
    expect(out.rebuilt).toBe('executable-left');
    expect(r.records.at(-1)).toMatchObject({ generation: 2, attempt: 1, rebuilt: true, rebuildReason: 'executable-left', outcome: 'ok' });
  });

  it('REQ-KER-011 同一代的多次只核对启动（停止后冷启动）不受准备尝试次数限制', async () => {
    const r = rig({ verifyRows: () => rowsFor([]) });
    for (let i = 0; i < 6; i++) await r.run([]);
    expect(r.records.map((x) => [x.generation, x.attempt, x.outcome])).toEqual([1, 2, 3, 4, 5, 6].map((n) => [1, n, 'ok']));
    expect(r.calls.filter((c) => c.startsWith('prepare'))).toHaveLength(1);
  });

  it('REQ-AUD-001 准备成功的审计写入失败即不启动，记录为 host-error 且实例不记为已准备', async () => {
    const r = rig({ verifyRows: () => rowsFor([]), auditFails: 'profile.prepared' });
    await expect(r.run([])).rejects.toMatchObject({ failureCode: 'host-error' });
    expect(r.records.at(-1)).toMatchObject({ outcome: 'failed', failureCode: 'host-error' });
    expect(r.profiles).toEqual([]);
  });

  it('REQ-EGR-005 实例记下当前代自上次重建起是否可执行', async () => {
    const r = rig({ verifyRows: (g) => (g === 1 ? rowsFor([ref('a')]) : rowsFor([])) });
    await r.run([ref('a')]);
    expect(r.profiles.at(-1)).toMatchObject({ g: 1, exec: true });
  });

  it('REQ-KER-011 超时把记录置为失败（timeout）', async () => {
    const r = rig();
    await expect(r.run([ref('a')], { deadline: Date.now() - 1 })).rejects.toMatchObject({ failureCode: 'timeout' });
    expect(r.records[0]).toMatchObject({ outcome: 'failed', failureCode: 'timeout' });
  });

  it('REQ-KER-011 参考行缺失即准备失败', async () => {
    const r = rig({ verifyRows: () => [] });
    await expect(r.run([ref('a', { referenceRows: {} })])).rejects.toMatchObject({ failureCode: 'reference-missing' });
  });
});

const native = (o: Partial<PluginArchiveRef> = {}) => ref('n', { packages: [{ name: '@guling-fixture/n', version: '1.0.0', integrity: 'x', hasInstallScript: false }, { name: 'native', version: '1.0.0', integrity: 'y', hasInstallScript: true }], ...o });
const approved = async () => [{ name: '@guling-fixture/n', version: '1.0.0', integrity: 'x', approved: false, publicRecord: true }, { name: 'native', version: '1.0.0', integrity: 'y', approved: true, publicRecord: true }];
describe('NFR-SEC-010 批准构建与启动前复核（规格 041 AC13、AC16）', () => {
  const served = [{ name: '@guling-fixture/n', version: '1.0.0' }, { name: 'native', version: '1.0.0' }];

  it('NFR-SEC-010 已批准且闭包可核对时在准备后执行构建，并记录构建的三元组', async () => {
    const set = [native()];
    const r = rig({ served, admission: approved, verifyRows: () => rowsFor(set) });
    await r.run(set);
    expect(r.calls).toEqual(['prepare:g1:1:1', 'build:g1:native@1.0.0', 'verify:g1']);
    expect((r.records[0] as unknown as { builds: unknown }).builds).toEqual([{ name: 'native', version: '1.0.0', integrity: 'y' }]);
  });

  it('REQ-KER-011 批准的构建失败即该代作废，同准备失败的重试规则', async () => {
    const set = [native()];
    const r = rig({ served, admission: approved, buildOk: [false, true], verifyRows: () => rowsFor(set) });
    await r.run(set);
    expect(r.calls).toEqual(['prepare:g1:1:1', 'build:g1:native@1.0.0', 'prepare:g1:1:1', 'build:g1:native@1.0.0', 'verify:g1']);
    expect(r.records.map((x) => [x.attempt, x.outcome, x.failureCode])).toEqual([[1, 'failed', 'build-failed'], [2, 'ok', null]]);
    const twice = rig({ served, admission: approved, buildOk: [false, false] });
    await expect(twice.run(set)).rejects.toMatchObject({ failureCode: 'build-failed' });
  });

  it('NFR-SEC-010 批准读取出错即拒绝，未批准或闭包不可核对即不构建', async () => {
    const set = [native()];
    const err = rig({ served, admission: async () => { throw new Error('db down'); } });
    await expect(err.run(set)).rejects.toMatchObject({ failureCode: 'build-not-approved' });
    expect(err.calls.some((c) => c.startsWith('build'))).toBe(false);
    const notPublic = rig({ served, admission: async () => (await approved()).map((x) => (x.name === '@guling-fixture/n' ? { ...x, publicRecord: false } : x)) });
    await expect(notPublic.run(set)).rejects.toMatchObject({ failureCode: 'build-closure-unverifiable' });
    const none = rig({ served });
    await expect(none.run(set)).rejects.toMatchObject({ failureCode: 'build-not-approved' });
  });

  it('REQ-PLG-004 启动前复核代中归档的可见性与撤回清单，不满足即重建后以新组合准备', async () => {
    const set = [ref('a')];
    const seen: number[] = [];
    const r = rig({ verifyRows: () => rowsFor(set), admissible: async (g) => (seen.push(g), g >= 2) });
    const out = await r.run(set);
    expect(seen).toEqual([1, 2]);
    expect(out.rebuilt).toBe('archive-inadmissible');
    expect(r.calls).toEqual(['prepare:g1:1:1', 'verify:g1', 'rebuild', 'ws:quarantine', 'prepare:g2:1:1', 'verify:g2']);
    // Never admissible (or the check errors): no start.
    const never = rig({ verifyRows: () => rowsFor(set), admissible: async () => { throw new Error('db down'); } });
    await expect(never.run(set)).rejects.toMatchObject({ failureCode: 'archive-inadmissible' });
    expect(never.profiles).toEqual([]);
    // A verify-only start (same set) is checked too.
    const again = rig({ verifyRows: () => rowsFor(set), admissible: async () => true });
    await again.run(set);
    await again.run(set);
    expect(again.calls.filter((c) => c.startsWith('prepare'))).toHaveLength(1);
  });
});

describe('规格 043 AC9 创作实例的准备', () => {
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const draft = (n: string, owner = 'm') => ref(n, { referenceRows: {}, trial: { origin: 'draft', trialId: `t-${n}`, draftOwner: owner } });
  const authoring = { memberId: 'm', facts: async () => ({ market: new Set<string>(), security: new Set<string>() }) };
  const extra = { policy: 'authoring' as const, authoring };

  it('REQ-PLG-005 创作实例的代从不执行批准构建，含草稿的代不会构建', async () => {
    const set = [native({ referenceRows: { [V]: { authoring: [] } } })];
    const r = rig({ served: [{ name: '@guling-fixture/n', version: '1.0.0' }, { name: 'native', version: '1.0.0' }], admission: approved });
    await expect(r.run(set, extra)).rejects.toMatchObject({ failureCode: 'authoring-build-unsupported' });
    expect(r.calls.some((c) => c.startsWith('build'))).toBe(false);
  });

  it('REQ-PLG-005 草稿的新行作为观察行接受；重复 id 即重建后核对失败 draft-row-rejected', async () => {
    const d = draft('d');
    const ok = rig({ verifyRows: () => [...base, { id: 'authored-row', bundle: d.root.name, enabled: true }] });
    const res = await ok.run([d], extra);
    expect(res.observedRows).toEqual({ [d.sha256]: ['authored-row'] });
    const dup = rig({ verifyRows: () => [...base, { id: 'tool-bash', bundle: d.root.name, enabled: true }] });
    await expect(dup.run([d], extra)).rejects.toMatchObject({ failureCode: 'draft-row-rejected' });
    expect(dup.records.map((x) => [x.generation, x.outcome, x.failureCode, x.rebuildReason])).toEqual([[1, 'failed', 'draft-row-rejected', null], [2, 'failed', 'draft-row-rejected', 'draft-row-rejected']]);
  });

  it('REQ-PLG-005 本人草稿离开试用集不重建；被审核污染的实例照常重建；污染只按组合计算', async () => {
    const d = draft('d');
    const rv = ref('r', { referenceRows: { [V]: { authoring: [] } }, trial: { origin: 'review', trialId: 't-r' } });
    const r = rig({ verifyRows: (g) => (g === 1 ? [...base, { id: 'authored-row', bundle: d.root.name, enabled: true }] : base) });
    await r.run([d], extra);
    await r.run([], extra); // the draft leaves: exempt
    expect(r.calls.filter((c) => c === 'rebuild')).toHaveLength(0);
    expect(r.records.map((x) => x.reviewTainted)).toEqual([false, false]);
    // a review item taints the generation; the draft leaving afterwards rebuilds
    const t = rig({ verifyRows: (g) => (g === 1 ? [...base, { id: 'authored-row', bundle: d.root.name, enabled: true }] : base) });
    await t.run([d, rv], extra);
    expect(t.records.at(-1)!.reviewTainted).toBe(true);
    await t.run([rv], extra);
    expect(t.calls.filter((c) => c === 'rebuild')).toHaveLength(1);
    expect(t.records.at(-1)).toMatchObject({ rebuildReason: 'executable-left', reviewTainted: true });
    // personal instances: never exempt (condition 4)
    const p = rig({ verifyRows: (g) => (g === 1 ? [...base, { id: 'fx-d', bundle: d.root.name, enabled: true }] : base) });
    await p.run([ref('d')], { authoring });
    await p.run([], { authoring });
    expect(p.calls.filter((c) => c === 'rebuild')).toHaveLength(1);
  });
});
