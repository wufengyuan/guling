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
  layout: { profileDir: 'profiles/acp', readOnlyEntries: [{ name: 'package.json', kind: 'file' }, { name: 'node_modules', kind: 'dir' }], emptyProfileEntries: ['package.json'], homePatch: 'cordis.patch.yml' },
  skillRoots: { dshHome: 'skills', agentsHome: 'skills' },
  parseRowList: (s) => JSON.parse(s) as KernelRow[],
  baseRows: () => base.map((r) => ({ ...r })),
};
const adapter = { profilePreparation: prep } as unknown as KernelAdapter;

function rig(o: { auditFails?: string; prepareThrows?: Error; prepareExit?: number[]; verifyRows?: (gen: number) => KernelRow[]; served?: { name: string; version: string }[]; report?: string } = {}) {
  const records: PreparationRecord[] = [];
  const calls: string[] = [];
  const exits = [...(o.prepareExit ?? [])];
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
    workspaceOp: async (_h: string, _i: string, op: string) => (calls.push(`ws:${op}`), { dir: '.guling-quarantine-x', moved: 2, gitConfigs: 1, removedKeys: 3, fallbackDirs: 0 }),
  } as unknown as PersonalHosts;
  const store: PreparationStore = {
    insert: async (r) => void records.push({ ...r, outcome: 'preparing', failureCode: null, finishedAt: null, durationMs: null, quarantine: null }),
    finish: async (_t, id, patch) => {
      const r = records.find((x) => x.id === id)!;
      if (r.outcome !== 'preparing') throw new Error('final');
      Object.assign(r, { outcome: patch.outcome, failureCode: patch.failureCode ?? null, finishedAt: new Date(), durationMs: patch.durationMs });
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
  const pipeline = new PreparationPipeline({ hosts, store, audit: { record: (e) => { if (e.type === o.auditFails) throw new Error('audit down'); audits.push(e.type); } }, clock: { now: () => new Date() } });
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
