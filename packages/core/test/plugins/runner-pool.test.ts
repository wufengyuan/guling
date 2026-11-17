// Spec 038 AC8 / AC11 / AC14: the plugin runner pool with in-memory fakes of the assignment store, runner control,
// supervisors and the data plane's catalog control.
import { describe, expect, it } from 'vitest';
import { RunnerLoadError, RunnerPool, type AssignmentRecord, type AssignmentStore, type PluginCatalogControl, type RunnerClass, type RunnerControl, type RunnerState, type SupervisorClient, type Verdict } from '../../src/index.ts';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const HASH = 'a'.repeat(64);
const HASH2 = 'b'.repeat(64);

/** A fake runner container + its supervisor: recycle restarts it (new instance) unless `stuck`. */
class FakeRunner {
  instance = 1;
  loaded: { pluginId: string; bundleHash: string; tenantId: string } | null = null;
  clean = true;
  stuck = false;
  /** Recycle requests refused before the control port listens (the runner is still in its startup self-check). */
  refuseRecycles = 0;
  bootNonce = 'n1';
  loads = 0;
  failLoad = false;
  readonly id: string;
  readonly cls: RunnerClass;
  constructor(id: string, cls: RunnerClass) {
    this.id = id;
    this.cls = cls;
  }
  restart() {
    this.instance++;
    this.loaded = null;
    this.bootNonce = `n${this.instance}`;
    this.clean = true;
  }
}

function setup(opts: { productionClass?: 'enabled' | 'disabled'; runners?: [string, RunnerClass][]; now?: () => number } = {}) {
  const runners = new Map((opts.runners ?? [['t1', 'trial'], ['t2', 'trial'], ['p1', 'production']]).map(([id, c]) => [id, new FakeRunner(id, c)] as const));
  const rows = new Map<string, AssignmentRecord>();
  const events: string[] = [];
  let clock = opts.now ?? (() => Date.now());
  const assignments: AssignmentStore = {
    async claim(tenantId, cls, candidates, a) {
      const free = candidates.find((c) => !rows.has(c));
      if (free === undefined) return undefined;
      rows.set(free, { runnerId: free, tenantId, class: cls, pluginId: a.pluginId, draftId: a.draftId, versionId: a.versionId, authorId: a.authorId, bundleHash: a.bundleHash, runnerInstance: null, status: 'loading', reloads: 0, reloadWindowStart: null, assignedAt: new Date(clock()), lastUsedAt: new Date(clock()) });
      return free;
    },
    async list(tenantId) {
      return [...rows.values()].filter((r) => r.tenantId === tenantId);
    },
    async get(tenantId, id) {
      const r = rows.get(id);
      return r?.tenantId === tenantId ? r : undefined;
    },
    async update(tenantId, id, u) {
      const r = rows.get(id);
      if (r === undefined || r.tenantId !== tenantId) return;
      if (u.status) r.status = u.status;
      if (u.runnerInstance !== undefined) r.runnerInstance = u.runnerInstance;
      if (u.reloads !== undefined) r.reloads = u.reloads;
      if (u.touch) r.lastUsedAt = new Date(clock());
    },
    async delete(tenantId, id) {
      if (rows.get(id)?.tenantId === tenantId) rows.delete(id);
    },
    async sweepTenants() {
      return [...new Set([...rows.values()].map((r) => r.tenantId)), ...published.map((p) => p.tenantId)];
    },
    async publishedPlugins(tenantId) {
      return published.filter((p) => p.tenantId === tenantId);
    },
    async sessionsUsing(_tenantId, id) {
      return sessionsOn.has(id) ? 1 : 0;
    },
  };
  const published: { tenantId: string; pluginId: string; versionId: string; bundleHash: string; manifestHash: string }[] = [];
  const sessionsOn = new Set<string>();
  const control: RunnerControl = {
    async state(id): Promise<RunnerState> {
      const r = runners.get(id)!;
      return { runnerId: id, class: r.cls, bootNonce: r.bootNonce, sandbox: 'gvisor', rootLimits: 'strict', keyCheck: 'strict', userns: 'host', tenantId: r.loaded?.tenantId ?? null, loaded: r.loaded === null ? null : { pluginId: r.loaded.pluginId, bundleHash: r.loaded.bundleHash } };
    },
    async load(id, req) {
      const r = runners.get(id)!;
      events.push(`load:${id}`);
      if (r.loaded !== null) throw new RunnerLoadError('already-loaded');
      if (r.failLoad) throw new RunnerLoadError('load-failed');
      r.loads++;
      r.loaded = { pluginId: req.pluginId, bundleHash: req.bundleHash, tenantId: req.tenantId };
    },
    async recycle(id) {
      events.push(`recycle:${id}`);
      const r = runners.get(id)!;
      if (r.refuseRecycles > 0) {
        r.refuseRecycles--;
        throw new Error('connect ECONNREFUSED');
      }
      if (!r.stuck) r.restart();
    },
  };
  const supervisors = new Map<string, SupervisorClient>(
    [...runners.values()].map((r) => [r.id, { verify: async (): Promise<Verdict> => ({ clean: r.clean, processCount: 2, residualCgroups: 0, callsDirEmpty: r.clean, runscStateEmpty: true, limitsMatch: true, runnerInstance: String(r.instance), observedAt: new Date().toISOString() }) }]),
  );
  const catalog: PluginCatalogControl = {
    async refresh(id) {
      events.push(`refresh:${id}`);
      return { collected: true, manifest: [{ name: 'bmi_category' }], manifestHash: 'c'.repeat(64), problems: [] };
    },
    async evict(id) {
      events.push(`evict:${id}`);
    },
  };
  const suspended: string[] = [];
  const pool = new RunnerPool({
    runners: [...runners.values()].map((r) => ({ id: r.id, class: r.cls })),
    supervisors,
    control,
    catalog,
    assignments,
    productionClass: opts.productionClass ?? 'disabled',
    bundleOf: async () => ({ name: 'p-bmi', bundle: { format: 1, name: 'p-bmi', files: { 'src/main.ts': 'x' } } }),
    recycleTimeoutMs: 200,
    pollIntervalMs: 1,
    trialIdleMs: 1000,
    sleep: async () => undefined,
    suspend: async (_t, pluginId) => void suspended.push(pluginId),
    ...(opts.now ? { clock: { now: () => new Date(clock()) } } : {}),
  });
  return { pool, runners, rows, events, published, sessionsOn, suspended, setClock: (f: () => number) => (clock = f) };
}

const trial = (tenantId: string, authorId: string, draftId = 'd1', bundleHash = HASH) => ({ tenantId, authorId, pluginId: 'p1', draftId, bundleHash });

describe('RunnerPool (spec 038 design 3a / 4)', () => {
  it('NFR-SEC-001 回收与换绑前先移出目录并等待确认', async () => {
    const { pool, events } = setup();
    const out = await pool.ensureTrial(trial(T1, 'm1'));
    events.length = 0;
    await pool.recycle(T1, out.runnerId, 'test');
    expect(events.indexOf(`evict:${out.runnerId}`)).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(`evict:${out.runnerId}`)).toBeLessThan(events.indexOf(`recycle:${out.runnerId}`));
    // A new bundle hash rebinds: eviction and recycle happen before the new load.
    const loaded = await pool.ensureTrial(trial(T1, 'm1'));
    events.length = 0;
    await pool.ensureTrial(trial(T1, 'm1', 'd1', HASH2));
    expect(events.slice(0, 2)).toEqual([`evict:${loaded.runnerId}`, `recycle:${loaded.runnerId}`]);
    expect(events.indexOf(`recycle:${loaded.runnerId}`)).toBeLessThan(events.findIndex((e) => e.startsWith('load:')));
  });

  it('NFR-SEC-001 回收只在监督观察到实例变化且 clean 后生效', async () => {
    const { pool, runners, rows } = setup();
    const out = await pool.ensureTrial(trial(T1, 'm1'));
    const r = runners.get(out.runnerId)!;
    // The runner claims to restart but the supervisor sees the same instance: the pin is never released.
    r.stuck = true;
    await expect(pool.recycle(T1, out.runnerId, 'test')).rejects.toMatchObject({ publicCode: 'plugin-runner-unavailable' });
    expect(rows.has(out.runnerId)).toBe(true);
    expect(pool.quarantinedRunners().get(out.runnerId)).toBe('recycle-unobserved');
  });

  it('NFR-SEC-001 运行器已自行重启、控制接口尚未监听时，回收重发直到监督观察到新实例（E2）', async () => {
    const { pool, runners, rows, events } = setup();
    const out = await pool.ensureTrial(trial(T1, 'm1'));
    const r = runners.get(out.runnerId)!;
    // The runner crashed and came back as a new instance; the supervisor already observes it, but its control port
    // does not listen yet. The first recycle request is refused and the runner does not restart by itself.
    r.restart();
    r.refuseRecycles = 2;
    const before = r.instance;
    events.length = 0;
    await pool.recycle(T1, out.runnerId, 'restarted');
    expect(events.filter((e) => e === `recycle:${out.runnerId}`)).toHaveLength(3);
    expect(r.instance).toBe(before + 1);
    expect(rows.has(out.runnerId)).toBe(false);
    expect(pool.quarantinedRunners().has(out.runnerId)).toBe(false);
    // A delivered recycle is never repeated: a runner that accepts it but keeps its instance is still quarantined.
    const again = await pool.ensureTrial(trial(T1, 'm1'));
    runners.get(again.runnerId)!.stuck = true;
    events.length = 0;
    await expect(pool.recycle(T1, again.runnerId, 'test')).rejects.toMatchObject({ publicCode: 'plugin-runner-unavailable' });
    expect(events.filter((e) => e === `recycle:${again.runnerId}`)).toHaveLength(1);
    expect(pool.quarantinedRunners().get(again.runnerId)).toBe('recycle-unobserved');
  });

  it('NFR-SEC-001 运行器自报的 bootNonce 不作判定', async () => {
    const { pool, runners, rows } = setup();
    const out = await pool.ensureTrial(trial(T1, 'm1'));
    const r = runners.get(out.runnerId)!;
    // A compromised runner reports a new bootNonce and an empty state without actually restarting.
    r.stuck = true;
    const realState = r.loaded;
    r.bootNonce = 'forged';
    await expect(pool.recycle(T1, out.runnerId, 'test')).rejects.toBeDefined();
    expect(rows.get(out.runnerId)?.tenantId).toBe(T1);
    expect(realState).not.toBeNull();
    // The assignment records the supervisor-observed instance, not the nonce.
    expect(rows.get(out.runnerId)?.runnerInstance).toBe(String(r.instance));
  });

  it('REQ-FAC-004 试跑运行容器空闲回收', async () => {
    let now = 1_000_000;
    const { pool, rows, sessionsOn } = setup({ now: () => now });
    const a = await pool.ensureTrial(trial(T1, 'm1'));
    const b = await pool.ensureTrial({ ...trial(T1, 'm2', 'd2'), pluginId: 'p2' });
    sessionsOn.add(b.runnerId);
    now += 2000;
    await pool.sweepIdle();
    expect(rows.has(a.runnerId)).toBe(false);
    expect(rows.has(b.runnerId)).toBe(true);
  });

  it('REQ-FAC-004 server 启动回收全部试跑运行容器', async () => {
    const { pool, rows, events } = setup();
    const a = await pool.ensureTrial(trial(T1, 'm1'));
    const b = await pool.ensureTrial({ ...trial(T2, 'm9', 'd9'), pluginId: 'p9' });
    events.length = 0;
    await pool.recycleAllTrial();
    expect(rows.size).toBe(0);
    expect(events).toEqual(expect.arrayContaining([`evict:${a.runnerId}`, `recycle:${a.runnerId}`, `evict:${b.runnerId}`, `recycle:${b.runnerId}`]));
  });

  it('REQ-TEN-002 插件运行容器按租户固定，换租户先重启且由监督确认', async () => {
    const { pool, runners, rows } = setup({ runners: [['t1', 'trial']] });
    const a = await pool.ensureTrial(trial(T1, 'm1'));
    // The only runner is pinned to T1: T2 gets 503 until it is recycled.
    await expect(pool.ensureTrial({ ...trial(T2, 'm9', 'd9'), pluginId: 'p9' })).rejects.toMatchObject({ publicCode: 'plugin-runner-unavailable' });
    const before = runners.get('t1')!.instance;
    await pool.recycle(T1, a.runnerId, 'idle');
    expect(runners.get('t1')!.instance).toBe(before + 1);
    const b = await pool.ensureTrial({ ...trial(T2, 'm9', 'd9'), pluginId: 'p9' });
    expect(b.runnerId).toBe('t1');
    expect(rows.get('t1')?.tenantId).toBe(T2);
    expect(runners.get('t1')!.loaded?.tenantId).toBe(T2);
  });

  it('REQ-FAC-002 不同作者不共用运行容器', async () => {
    const { pool } = setup();
    const a = await pool.ensureTrial(trial(T1, 'm1'));
    const b = await pool.ensureTrial({ ...trial(T1, 'm2', 'd2'), pluginId: 'p2' });
    expect(a.runnerId).not.toBe(b.runnerId);
    // The same author with the same draft and hash reuses the ready runner.
    const again = await pool.ensureTrial(trial(T1, 'm1'));
    expect(again.runnerId).toBe(a.runnerId);
  });

  it('REQ-FAC-004 生产插件 10 分钟内重载 3 次即暂停', async () => {
    let now = 5_000_000;
    const { pool, runners, published, suspended } = setup({ productionClass: 'enabled', now: () => now });
    published.push({ tenantId: T1, pluginId: 'pp', versionId: 'v1', bundleHash: HASH, manifestHash: 'c'.repeat(64) });
    await pool.reconcile(); // initial load
    expect(runners.get('p1')!.loaded).not.toBeNull();
    for (let i = 0; i < 3; i++) {
      // The supervisor observes a crash (instance change) each time.
      runners.get('p1')!.restart();
      now += 60_000;
      await pool.reconcile();
    }
    expect(suspended).toEqual(['pp']);
  });

  it('NFR-SEC-001 PLUGIN_PRODUCTION_CLASS 缺省 disabled 时不分配生产类别运行容器', async () => {
    const { pool, runners, published } = setup();
    published.push({ tenantId: T1, pluginId: 'pp', versionId: 'v1', bundleHash: HASH, manifestHash: 'c'.repeat(64) });
    await pool.reconcile();
    expect(runners.get('p1')!.loaded).toBeNull();
    expect(await pool.availability('production')).toEqual({ ok: false, reason: 'production-class-disabled' });
  });

  it('NFR-SEC-001 调用后监督标记的异常是持久的：运行器事后恢复干净也先回收', async () => {
    const { pool, rows, runners, events } = setup();
    const a = await pool.ensureTrial(trial(T1, 'm1'));
    // The data plane marked the assignment (plugin_runner_mark_anomalous); the runner looks clean again now.
    rows.get(a.runnerId)!.status = 'restarted';
    const instance = runners.get(a.runnerId)!.instance;
    events.length = 0;
    await pool.poll();
    expect(events).toEqual([`evict:${a.runnerId}`, `recycle:${a.runnerId}`]);
    expect(runners.get(a.runnerId)!.instance).toBe(instance + 1);
    expect(rows.has(a.runnerId)).toBe(false);
  });

  it('NFR-SEC-001 运行容器已在自行重启（监督暂时观察不到）时，回收以分配记录的实例为准', async () => {
    const { pool, rows, runners } = setup();
    const a = await pool.ensureTrial(trial(T1, 'm1'));
    const r = runners.get(a.runnerId)!;
    // The runner exited by itself (residue): it comes back as a new instance before the supervisor can be asked.
    r.restart();
    rows.get(a.runnerId)!.status = 'restarted';
    await pool.poll();
    expect(rows.has(a.runnerId)).toBe(false);
    expect(pool.quarantinedRunners().size).toBe(0);
  });

  it('REQ-FAC-004 加载失败即回收并给出 load-failed 问题', async () => {
    const { pool, runners, rows } = setup({ runners: [['t1', 'trial']] });
    runners.get('t1')!.failLoad = true;
    const out = await pool.ensureTrial(trial(T1, 'm1'));
    expect(out.problems.map((p) => p.code)).toEqual(['load-failed']);
    expect(rows.size).toBe(0);
  });
});
