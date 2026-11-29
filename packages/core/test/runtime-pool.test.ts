import { PersonalHostError } from '../src/personal-instances.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelProfile, type ProfilePreparation } from '@guling/kernel-port';
import { PreparationPipeline, RuntimePool, hostClassOf, type Clock, type PersonalAcquire, type PreparationRecord, type PreparationStore, type SupervisorClient, type Verdict } from '../src/index.ts';
import { HangableAdapter, MemoryInstances, MemoryKernels, MemoryLauncher, MemoryPersonalHosts, MemoryPersonalStore, TestChannel as TestChannelFor } from './runtime-fakes.ts';

/** Fake `runtime-dsh-np-sup`: the host instance id changes on every observed restart. */
class FakeSupervisor implements SupervisorClient {
  instance = 1;
  clean = true;
  /** The recycle request is accepted but the host never restarts (exit not observed). */
  ignoreRecycle = false;
  hang = false;
  calls = 0;
  async verify(): Promise<Verdict> {
    this.calls++;
    if (this.hang) return new Promise<Verdict>(() => undefined);
    return { clean: this.clean, processCount: this.clean ? 1 : 2, residualCgroups: 0, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: String(this.instance), observedAt: new Date().toISOString() };
  }
}

/** Launcher whose nonprod hosts accept `POST /host/recycle` (restart observed by their supervisor). */
class RecyclingLauncher extends MemoryLauncher {
  recycles: string[] = [];
  supervisors = new Map<string, FakeSupervisor>();
  async recycle(host: string) {
    this.recycles.push(host);
    // runtime-host refuses with 409 while instances run; the pool must never ask then.
    const running = (await this.list()).filter((id) => this.hostOf.get(id) === host);
    if (running.length > 0) throw new Error('409 instances-running');
    const sup = this.supervisors.get(host)!;
    if (!sup.ignoreRecycle) sup.instance++;
  }
  hostOf = new Map<string, string>();
  override async launch(host: string, plan: Parameters<MemoryLauncher['launch']>[1]) {
    this.hostOf.set(plan.instanceId, host);
    return super.launch(host, plan);
  }
}

class ManualClock implements Clock {
  t = Date.now();
  now() {
    return new Date(this.t);
  }
}

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const pools: RuntimePool[] = [];

function setup(options = {}, instanceSecrets?: (id: string, profile: { modelGateway: { baseUrl: string } }, tenantId: string) => Record<string, string> | Promise<Record<string, string>>, clock?: Clock) {
  const store = new MemoryInstances();
  const launcher = new RecyclingLauncher();
  const kernels = new MemoryKernels();
  const supervisors = new Map<string, FakeSupervisor>(kernels.hosts().filter((h) => h.hostClass === 'nonprod').map((h) => [h.host, new FakeSupervisor()]));
  launcher.supervisors = supervisors;
  const failures: string[] = [];
  const recovery: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const pool = new RuntimePool(
    { store, launcher, kernels, supervisors, ...(instanceSecrets ? { instanceSecrets } : {}), ...(clock ? { clock } : {}) },
    { maxSessionsPerInstance: 2, backoffMs: [10, 10, 10], healthTimeoutMs: 50, recyclePollMs: 5, recycleTimeoutMs: 200, log: (e) => void logs.push(e), ...options },
  );
  pool.onInstanceFailure((_t, id) => void failures.push(id));
  pool.onInstanceRecovery({
    recovering: (_t, id) => void recovery.push(`recovering:${id}`),
    recovered: (_t, id, driver) => void recovery.push(`recovered:${id}:${driver === pool.driverOf(id) ? 'current' : 'stale'}`),
  });
  pools.push(pool);
  return { pool, store, launcher, kernels, failures, recovery, logs, supervisors, np: supervisors.get('http://rh-np-1.0.0')! };
}
afterEach(async () => {
  for (const p of pools.splice(0)) await p.shutdown();
});

describe('REQ-SES-001 运行时池路由', () => {
  it('shares an instance per route key up to the cap, then starts another; never across tenants', async () => {
    const { pool, store } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    const b = await pool.acquire(T1, '1.0.0', profile);
    const c = await pool.acquire(T1, '1.0.0', profile);
    expect(a.instanceId).toBe(b.instanceId);
    expect(c.instanceId).not.toBe(a.instanceId);
    const other = await pool.acquire(T2, '1.0.0', profile);
    expect([a.instanceId, c.instanceId]).not.toContain(other.instanceId);
    expect(store.rows.get(other.instanceId)!.tenantId).toBe(T2);
    expect(a.instanceId).toMatch(/^g11111111-[0-9a-f]{8}-[0-9a-f]{6}$/);
  });

  it('separates kernel versions (two versions side by side, REQ-SES-008)', async () => {
    const { pool, store } = setup();
    const v1 = await pool.acquire(T1, '1.0.0', profile);
    const v2 = await pool.acquire(T1, '2.0.0', profile);
    expect(v1.instanceId).not.toBe(v2.instanceId);
    expect([store.rows.get(v1.instanceId)!.kernelVersion, store.rows.get(v2.instanceId)!.kernelVersion]).toEqual(['1.0.0', '2.0.0']);
  });

  it('starts concurrent requests for one route key on a single instance', async () => {
    const { pool } = setup();
    const [a, b] = await Promise.all([pool.acquire(T1, '1.0.0', profile), pool.acquire(T1, '1.0.0', profile)]);
    expect(a.instanceId).toBe(b.instanceId);
  });

  it('REQ-MOD-001 adds the per-instance secret to every plan; a failing secret source fails the instance (spec 013 AC2)', async () => {
    const { pool, launcher } = setup({}, (id) => ({ K: `glm_${id}.mac` }));
    const { instanceId } = await pool.acquire(T1, '1.0.0', profile);
    expect(launcher.plans.at(-1)!.instanceSecrets).toEqual({ K: `glm_${instanceId}.mac` });
    const broken = setup({}, () => {
      throw new Error('no key');
    });
    await expect(broken.pool.acquire(T1, '1.0.0', profile)).rejects.toMatchObject({ status: 503 });
    expect([...broken.store.rows.values()].map((r) => r.status)).toEqual(['failed']);
  });

  it('REQ-MOD-001 async secrets (Transit, spec 019 AC6) receive the tenant; a rejection fails the instance with 503', async () => {
    const seen: string[] = [];
    const { pool, launcher } = setup({}, async (id, _p, tenantId) => (seen.push(tenantId), { K: `glm3_${id}` }));
    const { instanceId } = await pool.acquire(T1, '1.0.0', profile);
    expect(seen).toEqual([T1]);
    expect(launcher.plans.at(-1)!.instanceSecrets).toEqual({ K: `glm3_${instanceId}` });
    const broken = setup({}, () => Promise.reject(new Error('sealed')));
    await expect(broken.pool.acquire(T1, '1.0.0', profile)).rejects.toMatchObject({ status: 503 });
    expect([...broken.store.rows.values()].map((r) => r.status)).toEqual(['failed']);
  });

  it('reports runtime-host failures as unavailable and records the instance as failed', async () => {
    const { pool, launcher, store } = setup();
    launcher.failNext = true;
    await expect(pool.acquire(T1, '1.0.0', profile)).rejects.toMatchObject({ status: 503 });
    expect([...store.rows.values()].map((r) => r.status)).toEqual(['failed']);
  });
});

describe('REQ-SES-002 / NFR-AVL-002 实例故障', () => {
  it('a kernel without in-place recovery: a crash interrupts its sessions and a new instance is started with backoff', async () => {
    const { pool, launcher, store, failures, kernels } = setup();
    kernels.adapter.resumable = false;
    const a = await pool.acquire(T1, '1.0.0', profile);
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => failures).toEqual([a.instanceId]);
    await expect.poll(() => [...store.rows.values()].filter((r) => r.status === 'ready').length, { timeout: 2000 }).toBe(1);
    expect(store.rows.get(a.instanceId)!.status).toBe('failed');
    expect(launcher.removed).toContain(a.instanceId);
  });

  it('AC2: stops restarting and raises an alert after three failed restarts', async () => {
    const logs: Record<string, unknown>[] = [];
    const { pool, launcher, kernels } = setup({ log: (e: Record<string, unknown>) => void logs.push(e) });
    kernels.adapter.resumable = false;
    const a = await pool.acquire(T1, '1.0.0', profile);
    const realLaunch = launcher.launch.bind(launcher);
    let attempts = 0;
    launcher.launch = async () => {
      attempts++;
      throw new Error('runtime-host down');
    };
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => logs.find((e) => e.event === 'instance.restart-gave-up'), { timeout: 2000 }).toMatchObject({ level: 'alert', tenantId: T1 });
    expect(attempts).toBe(3);
    launcher.launch = realLaunch;
  });

  it('a hung instance is killed after consecutive failed health checks (kernel without in-place recovery)', async () => {
    const { pool, kernels, failures } = setup({ healthFailuresBeforeKill: 3 });
    kernels.adapter.resumable = false;
    const a = await pool.acquire(T1, '1.0.0', profile);
    await pool.checkHealth();
    expect(failures).toEqual([]);
    kernels.adapter.hang = true;
    for (let i = 0; i < 3; i++) await pool.checkHealth();
    await expect.poll(() => failures).toEqual([a.instanceId]);
  });
});

describe('REQ-SES-003 / REQ-SES-008 排空与对账', () => {
  it('draining instances get no new sessions and stop when the last session ends', async () => {
    const { pool, launcher } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    await pool.drain(T1, a.instanceId);
    const b = await pool.acquire(T1, '1.0.0', profile);
    expect(b.instanceId).not.toBe(a.instanceId);
    await pool.release(T1, a.instanceId);
    expect(launcher.removed).toContain(a.instanceId);
  });

  it('drains instances whose route key no space maps to any more', async () => {
    const { pool, store } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    await pool.reconcileRoutes(T1, new Set());
    expect(store.rows.get(a.instanceId)!.status).toBe('draining');
  });

  it('removes orphans left by a previous server process and reports them failed', async () => {
    const { store, launcher, failures, pool } = setup();
    await store.insert({ id: 'gorphan-1', tenantId: T1, routeKey: 'k', kernelVersion: '1.0.0', dialect: 'fake-1', host: 'http://rh', status: 'ready', activeSessions: 3, restarts: 0 });
    expect(await pool.reconcileOnStartup()).toBe(1);
    expect(launcher.removed).toContain('gorphan-1');
    expect(store.rows.get('gorphan-1')!.status).toBe('failed');
    expect(failures).toEqual(['gorphan-1']);
  });
});

describe('REQ-SES-002 / NFR-AVL-002 原地重启（规格 009）', () => {
  it('AC1: a crash restarts the same instance in place, keeps its state dirs, and reports recovering → recovered', async () => {
    const { pool, launcher, store, failures, recovery } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    const before = pool.driverOf(a.instanceId);
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => recovery).toEqual([`recovering:${a.instanceId}`, `recovered:${a.instanceId}:current`]);
    expect(launcher.relaunches).toEqual([{ id: a.instanceId, stateDirs: ['state'] }]);
    expect(failures).toEqual([]);
    expect(launcher.removed).toEqual([]);
    expect(store.rows.get(a.instanceId)).toMatchObject({ status: 'ready', activeSessions: 1, restarts: 1 });
    expect(pool.driverOf(a.instanceId)).not.toBe(before);
    expect(await pool.whenRecovered(a.instanceId, 100)).toBe(true);
  });

  it('while restarting the instance is starting, has no driver, takes no new sessions, and whenRecovered waits', async () => {
    const { pool, launcher, store } = setup({ backoffMs: [200, 10, 10] });
    const a = await pool.acquire(T1, '1.0.0', profile);
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => store.rows.get(a.instanceId)!.status).toBe('starting');
    expect(pool.driverOf(a.instanceId)).toBeUndefined();
    expect(pool.isRecovering(a.instanceId)).toBe(true);
    const other = await pool.acquire(T1, '1.0.0', profile);
    expect(other.instanceId).not.toBe(a.instanceId);
    expect(await pool.whenRecovered(a.instanceId, 5000)).toBe(true);
    expect(pool.driverOf(a.instanceId)).toBeDefined();
  });

  it('one crash recovers once: the health-check path does not delete the instance, and old-process exits are ignored', async () => {
    const { pool, launcher, kernels, recovery } = setup({ healthFailuresBeforeKill: 3 });
    await pool.acquire(T1, '1.0.0', profile);
    kernels.adapter.hang = true;
    for (let i = 0; i < 3; i++) await pool.checkHealth();
    kernels.adapter.hang = false;
    await expect.poll(() => recovery.length).toBe(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(launcher.relaunches).toHaveLength(1); // relaunch stopped the hung process: its exit belongs to the old generation
    expect(launcher.removed).toEqual([]);
    await pool.checkHealth();
    expect(launcher.relaunches).toHaveLength(1);
  });

  it('AC4: three failed relaunches give up: instance removed, sessions interrupted, alert', async () => {
    const { pool, launcher, store, failures, logs } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    launcher.failRelaunches = 3;
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => failures).toEqual([a.instanceId]);
    expect(launcher.relaunches).toHaveLength(3);
    expect(store.rows.get(a.instanceId)!.status).toBe('failed');
    expect(launcher.removed).toContain(a.instanceId);
    expect(logs.find((e) => e.event === 'instance.recover-gave-up')).toMatchObject({ level: 'alert', tenantId: T1, instanceId: a.instanceId });
    expect(await pool.whenRecovered(a.instanceId, 100)).toBe(false);
  });

  it('AC4: a third crash within the stability window gives up without another relaunch (crash loop)', async () => {
    const { pool, launcher, failures, logs } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    for (let i = 0; i < 2; i++) {
      launcher.channels.get(a.instanceId)!.crash();
      await expect.poll(() => pool.driverOf(a.instanceId) !== undefined && launcher.relaunches.length === i + 1).toBe(true);
    }
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => failures).toEqual([a.instanceId]);
    expect(launcher.relaunches).toHaveLength(2);
    expect(logs.find((e) => e.event === 'instance.recover-gave-up')).toMatchObject({ reason: 'crash-loop' });
  });

  it('crashes far enough apart do not accumulate', async () => {
    const { pool, launcher, failures, store } = setup({ stableMs: 30 });
    const a = await pool.acquire(T1, '1.0.0', profile);
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 40));
      launcher.channels.get(a.instanceId)!.crash();
      await expect.poll(() => launcher.relaunches.length === i + 1 && pool.driverOf(a.instanceId) !== undefined).toBe(true);
    }
    expect(failures).toEqual([]);
    expect(store.rows.get(a.instanceId)!.restarts).toBe(1);
  });

  it('a draining instance stays draining after recovery; drain during recovery is kept; shutdown stops a recovery', async () => {
    const { pool, launcher, store } = setup({ backoffMs: [100, 10, 10] });
    const a = await pool.acquire(T1, '1.0.0', profile);
    await pool.drain(T1, a.instanceId);
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => pool.driverOf(a.instanceId) !== undefined, { timeout: 2000 }).toBe(true);
    expect(store.rows.get(a.instanceId)!.status).toBe('draining');
    const b = await pool.acquire(T1, '1.0.0', profile);
    launcher.channels.get(b.instanceId)!.crash();
    await expect.poll(() => pool.isRecovering(b.instanceId)).toBe(true);
    await pool.drain(T1, b.instanceId);
    await expect.poll(() => pool.driverOf(b.instanceId) !== undefined, { timeout: 2000 }).toBe(true);
    expect(store.rows.get(b.instanceId)!.status).toBe('draining');
    const c = await pool.acquire(T1, '1.0.0', profile);
    launcher.channels.get(c.instanceId)!.crash();
    await expect.poll(() => pool.isRecovering(c.instanceId)).toBe(true);
    await pool.shutdown();
    await new Promise((r) => setTimeout(r, 150));
    expect(launcher.relaunches.filter((x) => x.id === c.instanceId)).toHaveLength(0);
  });

  it('recovery uses the adapter the instance started with, even if the registry changed', async () => {
    const { pool, launcher, kernels, recovery } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    const original = kernels.adapter;
    kernels.adapter = new HangableAdapter();
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => recovery.length).toBe(2);
    expect(original.connects).toBe(2);
    expect(kernels.adapter.connects).toBe(0);
  });
});

describe('REQ-SES-002 规格 003 遗留项（规格 009 AC6）', () => {
  it('a failed removal is retried on later health rounds (first failure alerts)', async () => {
    const { pool, launcher, kernels, logs } = setup();
    kernels.adapter.resumable = false;
    const a = await pool.acquire(T1, '1.0.0', profile);
    launcher.failRemoves = 1;
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => logs.some((e) => e.event === 'instance.remove-failed')).toBe(true);
    expect(logs.find((e) => e.event === 'instance.remove-failed')).toMatchObject({ level: 'alert' });
    await pool.checkHealth();
    expect(launcher.removed).toContain(a.instanceId);
    expect(logs.some((e) => e.event === 'instance.removed-after-retry')).toBe(true);
  });

  it('startup removes every instance the hosts still run; an unreachable host alerts and is swept later, sparing live instances', async () => {
    const { pool, launcher, logs } = setup();
    launcher.channels.set('gleft-over-1', new TestChannelFor());
    launcher.failList = true;
    await pool.reconcileOnStartup();
    expect(logs.find((e) => e.event === 'instance.host-unreachable')).toMatchObject({ level: 'alert' });
    const live = await pool.acquire(T1, '1.0.0', profile);
    launcher.failList = false;
    await pool.checkHealth();
    expect(launcher.removed).toContain('gleft-over-1');
    expect(launcher.removed).not.toContain(live.instanceId);
  });
});

describe('规格 009 安全审查（L1、L2）', () => {
  it('a relaunch that completes after shutdown does not resurrect the instance', async () => {
    const { pool, launcher, recovery, store } = setup({ backoffMs: [10] });
    const a = await pool.acquire(T1, '1.0.0', profile);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = launcher.relaunch.bind(launcher);
    launcher.relaunch = async (h, id, plan) => {
      await gate;
      return real(h, id, plan);
    };
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => pool.isRecovering(a.instanceId)).toBe(true);
    await expect.poll(() => launcher.relaunches.length === 0).toBe(true);
    const shutdown = pool.shutdown();
    release();
    await shutdown;
    await new Promise((r) => setTimeout(r, 50));
    expect(recovery.filter((r) => r.startsWith('recovered'))).toEqual([]);
    expect(store.rows.get(a.instanceId)!.status).not.toBe('ready');
    expect(launcher.removed).toContain(a.instanceId);
  });

  it('a host sweep spares an instance that is still being launched', async () => {
    const { pool, launcher } = setup();
    launcher.failList = true;
    await pool.reconcileOnStartup();
    launcher.failList = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = launcher.launch.bind(launcher);
    launcher.launch = async (h, plan) => {
      const c = await real(h, plan);
      await gate; // launched on the host, not yet registered as live
      return c;
    };
    const acquiring = pool.acquire(T1, '1.0.0', profile);
    await expect.poll(() => launcher.channels.size).toBe(1);
    await pool.checkHealth(); // retries the pending sweep while the instance is launching
    release();
    const a = await acquiring;
    expect(launcher.removed).not.toContain(a.instanceId);
  });
});

describe('REQ-FAC-002 试跑池（ADR-0043，规格 036 AC6）', () => {
  it('REQ-FAC-002 试跑池上限与空闲停止', async () => {
    const { pool, store, launcher } = setup({ trialMaxInstances: 2, trialIdleMs: 0, maxSessionsPerInstance: 1 });
    const space = await pool.acquire(T1, '1.0.0', profile);
    const t1 = await pool.acquire(T1, '1.0.0', profile, 'trial');
    // Never a space instance, marked trial, keyed apart from the space route (the default pool keeps its key).
    expect(t1.instanceId).not.toBe(space.instanceId);
    expect(store.rows.get(t1.instanceId)!.trial).toBe(true);
    expect(store.rows.get(space.instanceId)!.trial).toBe(false);
    expect(store.rows.get(t1.instanceId)!.routeKey).not.toBe(store.rows.get(space.instanceId)!.routeKey);
    // Spec 038 R92: the nonprod host is pinned to one tenant, so the second trial instance is the same tenant's.
    const t2 = await pool.acquire(T1, '1.0.0', profile, 'trial');
    expect(t2.instanceId).not.toBe(t1.instanceId);
    // Two trial instances live: a third is refused (503 trial-unavailable), no fallback to a space instance.
    await expect(pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ status: 503, publicCode: 'trial-unavailable' });
    // Idle: released trial instances stop and their directory (state included) is removed; space instances stay.
    await pool.release(T1, t1.instanceId);
    await pool.release(T1, space.instanceId);
    expect(await pool.stopIdleTrials()).toBe(1);
    expect(launcher.removed).toContain(t1.instanceId);
    expect(launcher.removed).not.toContain(space.instanceId);
    expect(store.rows.get(t2.instanceId)!.status).toBe('ready');
  });

  it('REQ-FAC-002 试跑实例崩溃不影响空间实例，且不做路由重启（冷却）', async () => {
    const { pool, launcher, store, failures, kernels } = setup({ trialCooldownMs: 60_000 });
    kernels.adapter.resumable = false; // both classes share it unless a test sets nonprodAdapter
    const space = await pool.acquire(T1, '1.0.0', profile);
    const trial = await pool.acquire(T1, '1.0.0', profile, 'trial');
    launcher.channels.get(trial.instanceId)!.crash();
    await expect.poll(() => failures).toEqual([trial.instanceId]);
    await new Promise((r) => setTimeout(r, 60));
    // No restarted trial instance; the space instance keeps running.
    expect([...store.rows.values()].filter((r) => r.trial === true && r.status === 'ready')).toEqual([]);
    expect(store.rows.get(space.instanceId)!.status).toBe('ready');
    expect(pool.driverOf(space.instanceId)).toBeDefined();
    await expect(pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ publicCode: 'trial-unavailable' });
  });

  it('route reconciliation never drains trial instances (they stop when idle)', async () => {
    const { pool, store } = setup();
    const trial = await pool.acquire(T1, '1.0.0', profile, 'trial');
    await pool.reconcileRoutes(T1, new Set());
    expect(store.rows.get(trial.instanceId)!.status).toBe('ready');
  });
});

describe('REQ-FAC-004 / REQ-SES-002 / REQ-TEN-002 非生产宿主（规格 038 设计第 8 节）', () => {
  it('REQ-FAC-004 试跑池只在非生产宿主上启动，不回退', async () => {
    const seen: { id: string; baseUrl: string }[] = [];
    const { pool, store, launcher, kernels, logs } = setup({}, (id, p) => (seen.push({ id, baseUrl: p.modelGateway.baseUrl }), { K: 'k' }));
    expect([hostClassOf('trial'), hostClassOf(''), hostClassOf('release:r1')]).toEqual(['nonprod', 'production', 'production']);
    expect(() => hostClassOf('other')).toThrow();
    const space = await pool.acquire(T1, '1.0.0', profile);
    const trial = await pool.acquire(T1, '1.0.0', profile, 'trial');
    expect(store.rows.get(space.instanceId)).toMatchObject({ host: 'http://rh-1.0.0', trial: false });
    expect(store.rows.get(trial.instanceId)).toMatchObject({ host: 'http://rh-np-1.0.0', trial: true });
    expect(launcher.hostOf.get(trial.instanceId)).toBe('http://rh-np-1.0.0');
    // Only the model gateway address differs: the nonprod instance talks to the kernel-np listener.
    expect(seen).toEqual([
      { id: space.instanceId, baseUrl: 'http://gw/v1' },
      { id: trial.instanceId, baseUrl: 'http://gw-np/v1' },
    ]);
    expect(pool.instanceClassOf(trial.instanceId)).toBe('nonprod');
    expect(pool.instanceClassOf(space.instanceId)).toBe('production');
    // Events carry the instance class.
    expect(logs.filter((e) => e.event === 'instance.ready').map((e) => e.instanceClass)).toEqual(['production', 'nonprod']);
    // No nonprod host configured: trial is unavailable and nothing starts on the production host (no fallback).
    const bare = setup();
    bare.kernels.nonprod = false;
    await expect(bare.pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ status: 503, publicCode: 'trial-unavailable' });
    expect(bare.launcher.plans).toHaveLength(0);
    expect(bare.store.rows.size).toBe(0);
    // A nonprod host without a supervisor hosts no trial either (its tenant pin cannot be verified).
    const unsupervised = setup();
    unsupervised.supervisors.clear();
    await expect(unsupervised.pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ publicCode: 'trial-unavailable' });
    expect(unsupervised.logs.find((e) => e.event === 'runtime.nonprod-unsupervised')).toMatchObject({ level: 'alert' });
    expect(kernels.resolve('1.0.0', 'nonprod')!.host).not.toBe(kernels.resolve('1.0.0')!.host);
  });

  it('REQ-SES-002 试跑实例放弃后不做路由重启并进入冷却', async () => {
    const clock = new ManualClock();
    const { pool, launcher, store, failures, logs, kernels } = setup({ trialCooldownMs: 60_000 }, undefined, clock);
    kernels.nonprodAdapter = new HangableAdapter(); // in-place recovery (resumable) on the nonprod host
    const space = await pool.acquire(T1, '1.0.0', profile);
    const trial = await pool.acquire(T1, '1.0.0', profile, 'trial');
    const launches = launcher.plans.length;
    launcher.failRelaunches = 3;
    launcher.channels.get(trial.instanceId)!.crash();
    await expect.poll(() => failures).toEqual([trial.instanceId]);
    expect(logs.find((e) => e.event === 'instance.recover-gave-up')).toMatchObject({ level: 'alert', instanceClass: 'nonprod', reason: 'relaunch-failed' });
    await new Promise((r) => setTimeout(r, 60));
    // Given up: no route restart (no new launch, no new trial instance); the space instance is untouched.
    expect(launcher.plans.length - launches).toBe(3); // the three in-place relaunch attempts only
    expect([...store.rows.values()].filter((r) => r.trial === true && r.status !== 'failed')).toEqual([]);
    expect(store.rows.get(space.instanceId)!.status).toBe('ready');
    // The route cools down (NONPROD_CRASH_COOLDOWN_MINUTES); afterwards trial sessions start again.
    await expect(pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ status: 503, publicCode: 'trial-unavailable' });
    clock.t += 59_000;
    await expect(pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ publicCode: 'trial-unavailable' });
    clock.t += 2_000;
    const again = await pool.acquire(T1, '1.0.0', profile, 'trial');
    expect(again.instanceId).not.toBe(trial.instanceId);
  });

  it('NFR-AVL-001 挂起的非生产宿主不推迟生产健康检查', async () => {
    const { pool, launcher, logs, np } = setup({ healthFailuresBeforeKill: 100 });
    const space = await pool.acquire(T1, '1.0.0', profile);
    const trial = await pool.acquire(T1, '1.0.0', profile, 'trial');
    // Count production health checks.
    const driver = pool.driverOf(space.instanceId)!;
    const original = driver.healthCheck!.bind(driver);
    let checks = 0;
    driver.healthCheck = (ms: number) => (checks++, original(ms));
    // The nonprod runtime-host hangs: its first removal fails, every later call never answers; its supervisor hangs too.
    let npRemoves = 0;
    let unblock!: () => void;
    const blocked = new Promise<void>((r) => (unblock = r));
    const realRemove = launcher.remove.bind(launcher);
    launcher.remove = async (host, id) => {
      if (!host.includes('rh-np')) return realRemove(host, id);
      npRemoves++;
      if (npRemoves === 1) throw new Error('runtime-host hung');
      await blocked;
      return realRemove(host, id);
    };
    await pool.release(T1, trial.instanceId);
    await pool.drain(T1, trial.instanceId); // stop → removal fails → pending on the nonprod host
    // Nonprod removal failures are warned, not alerted, until they persist for 10 minutes.
    expect(logs.find((e) => e.event === 'instance.remove-failed')).toMatchObject({ level: 'warn', instanceClass: 'nonprod' });
    np.hang = true;
    const round1 = pool.checkHealth();
    await expect.poll(() => checks, { timeout: 2000 }).toBeGreaterThanOrEqual(1);
    const round2 = pool.checkHealth(); // the nonprod lane is still in flight: skipped, production runs again
    await expect.poll(() => checks, { timeout: 2000 }).toBeGreaterThanOrEqual(2);
    await round2;
    expect(npRemoves).toBe(2); // single flight per host: the hung retry is not repeated
    unblock();
    await round1;
    expect(launcher.removed).toContain(trial.instanceId);
  });

  it('NFR-AVL-001 非生产的 instance.remove-failed 持续 10 分钟才告警', async () => {
    const clock = new ManualClock();
    const { pool, launcher, logs } = setup({}, undefined, clock);
    const trial = await pool.acquire(T1, '1.0.0', profile, 'trial');
    launcher.failRemoves = 100;
    await pool.release(T1, trial.instanceId);
    await pool.drain(T1, trial.instanceId);
    await pool.checkHealth();
    expect(logs.filter((e) => e.event === 'instance.remove-failed' && e.level === 'alert')).toEqual([]);
    clock.t += 10 * 60_000;
    await pool.checkHealth();
    await pool.checkHealth();
    expect(logs.filter((e) => e.event === 'instance.remove-failed' && e.level === 'alert')).toHaveLength(1);
    launcher.failRemoves = 0;
  });

  it('REQ-SES-002 远程启动超时', async () => {
    const { pool, launcher, store, logs } = setup({ launchTimeoutMs: 50 });
    const late: TestChannelFor[] = [];
    const real = launcher.launch.bind(launcher);
    launcher.launch = async (host, plan) => {
      const c = await real(host, plan);
      late.push(c);
      await new Promise((r) => setTimeout(r, 200)); // runtime-host answers after the deadline
      return c;
    };
    const started = Date.now();
    await expect(pool.acquire(T1, '1.0.0', profile)).rejects.toMatchObject({ status: 503 });
    expect(Date.now() - started).toBeLessThan(1000);
    const [row] = [...store.rows.values()];
    expect(row!.status).toBe('failed');
    expect(launcher.removed).toContain(row!.id);
    expect(logs.find((e) => e.event === 'instance.start-failed')).toMatchObject({ instanceClass: 'production', error: expect.stringContaining('launch timeout') });
    // The channel that arrives after the deadline is closed, never used.
    await expect.poll(async () => Promise.race([late[0]!.exited.then(() => 'closed'), new Promise((r) => setTimeout(() => r('open'), 10))]), { timeout: 2000 }).toBe('closed');
    expect(pool.driverOf(row!.id)).toBeUndefined();
  });

  it('REQ-TEN-002 非生产宿主按租户固定，有实例时其他租户 503，空闲时重启并经监督确认后换租户', async () => {
    const { pool, launcher, np, failures, logs } = setup({ trialIdleMs: 0 });
    const HOST = 'http://rh-np-1.0.0';
    // Unknown pin (fresh server): the host is recycled and pinned only after the supervisor sees a new, clean instance.
    const a = await pool.acquire(T1, '1.0.0', profile, 'trial');
    expect(launcher.recycles).toEqual([HOST]);
    expect(pool.pinOf(HOST)).toEqual({ tenantId: T1, instance: '2' });
    // Same tenant, another trial instance: no recycle.
    const other = KernelProfile.parse({ modelGateway: { ...profile.modelGateway, models: [{ id: 'm' }, { id: 'n' }] } });
    const a2 = await pool.acquire(T1, '1.0.0', other, 'trial');
    expect(a2.instanceId).not.toBe(a.instanceId);
    expect(launcher.recycles).toHaveLength(1);
    // Another tenant while instances run: 503, nothing recycled.
    await expect(pool.acquire(T2, '1.0.0', profile, 'trial')).rejects.toMatchObject({ status: 503, publicCode: 'trial-unavailable' });
    expect(launcher.recycles).toHaveLength(1);
    // Host idle: recycle, supervisor observes a new instance id with only baseline processes, then the new tenant.
    await pool.release(T1, a.instanceId);
    await pool.release(T1, a2.instanceId);
    expect(await pool.stopIdleTrials()).toBe(2);
    const b = await pool.acquire(T2, '1.0.0', profile, 'trial');
    expect(launcher.recycles).toHaveLength(2);
    expect(pool.pinOf(HOST)).toEqual({ tenantId: T2, instance: '3' });
    expect(b.instanceId).not.toBe(a.instanceId);
    // The supervisor observes a host restart while instances run: every instance on the host is failed, the pin dropped.
    np.instance = 99;
    await pool.checkHealth();
    expect(failures).toContain(b.instanceId);
    expect(pool.pinOf(HOST)).toBeUndefined();
    expect(logs.find((e) => e.event === 'runtime.nonprod-host-restarted')).toMatchObject({ level: 'alert', instances: 1 });
    // A recycle the supervisor never observes (host did not restart) refuses; so does a restart with leftover processes.
    np.ignoreRecycle = true;
    await expect(pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ publicCode: 'trial-unavailable' });
    expect(logs.find((e) => e.event === 'runtime.nonprod-recycle-unobserved')).toMatchObject({ level: 'alert' });
    expect(pool.pinOf(HOST)).toBeUndefined();
    np.ignoreRecycle = false;
    np.clean = false;
    await expect(pool.acquire(T1, '1.0.0', profile, 'trial')).rejects.toMatchObject({ publicCode: 'trial-unavailable' });
    expect(pool.pinOf(HOST)).toBeUndefined();
    np.clean = true;
    await pool.acquire(T1, '1.0.0', profile, 'trial');
    expect(pool.pinOf(HOST)?.tenantId).toBe(T1);
  });
});

// ── Spec 039: personal instances ─────────────────────────────────────────────────────────────────────────────
const M1 = '33333333-3333-4333-8333-333333333333';
const M2 = '44444444-4444-4444-8444-444444444444';
const S1 = '55555555-5555-4555-8555-555555555555';

function personalSetup(options: Record<string, unknown> = {}, hosts?: Record<string, string>, budgetMiB?: number) {
  const store = new MemoryInstances();
  const launcher = new RecyclingLauncher();
  const kernels = new MemoryKernels();
  const personalHosts = new MemoryPersonalHosts(hosts, budgetMiB);
  const personalStore = new MemoryPersonalStore(store);
  const supervisors = new Map<string, FakeSupervisor>(kernels.hosts().filter((h) => h.hostClass === 'nonprod').map((h) => [h.host, new FakeSupervisor()]));
  launcher.supervisors = supervisors;
  const failures: string[] = [];
  const recovery: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const pool = new RuntimePool(
    { store, launcher, kernels, supervisors, personalHosts, personalStore, instanceSecrets: () => ({ K: 'synthetic-key' }) },
    { maxSessionsPerInstance: 28, backoffMs: [10, 10, 10], healthTimeoutMs: 200, recyclePollMs: 5, recycleTimeoutMs: 500, personalAllowDevForm: true, log: (e) => void logs.push(e), ...options },
  );
  pool.onInstanceFailure((_t, id) => void failures.push(id));
  pool.onInstanceRecovery({ recovering: (_t, id) => void recovery.push(`recovering:${id}`), recovered: (_t, id) => void recovery.push(`recovered:${id}`) });
  pools.push(pool);
  return { pool, store, launcher, personalHosts, personalStore, failures, recovery, logs };
}
const req = (o: Partial<PersonalAcquire> = {}): PersonalAcquire => ({ tenantId: T1, memberId: M1, spaceId: S1, purpose: 'clinical', kernelVersion: '1.0.0', profile, domainOnly: false, executableContent: false, files: [], ...o });

describe('REQ-SES-010 个人实例（规格 039）', () => {
  it('REQ-SES-010 交互会话只在个人实例上且不回退', async () => {
    const { pool, launcher, personalHosts } = personalSetup();
    const a = await pool.acquirePersonal(req());
    expect(a.started).toBe(true);
    expect(launcher.plans).toHaveLength(0); // never a shared or trial host
    const spec = personalHosts.launches[0]!;
    expect(spec).toMatchObject({ instanceId: a.instanceId, tenantId: T1, memberId: M1, spaceId: S1, purpose: 'clinical', instanceSecrets: { K: 'synthetic-key' } });
    // ${INSTANCE_ROOT}/<plan file> is rewritten under profile/ (the sandbox mounts plan files read-only there).
    for (const f of spec.profileFiles) expect(spec.exec.args).not.toContain(`\${INSTANCE_ROOT}/${f.name}`);
    // No personal host at all → 503, never a fallback.
    const none = personalSetup({}, {});
    await expect(none.pool.acquirePersonal(req())).rejects.toMatchObject({ publicCode: 'personal-unavailable' });
    expect(none.launcher.plans).toHaveLength(0);
  });

  it('REQ-PLG-005 部署没有非生产个人宿主时创作实例 503 authoring-unavailable，不回退到生产个人宿主', async () => {
    // only production personal hosts are configured: an authoring instance is refused before anything is launched
    const { pool, launcher } = personalSetup();
    await expect(pool.acquirePersonal(req({ instanceClass: 'authoring', capabilityPolicy: 'authoring' }))).rejects.toMatchObject({ publicCode: 'authoring-unavailable' });
    expect(launcher.plans).toHaveLength(0);
  });

  it('REQ-SES-010 没有个人宿主即 503 不回退', async () => {
    const { pool, personalHosts, launcher } = personalSetup();
    for (const h of personalHosts.state.values()) h.down = true;
    await expect(pool.acquirePersonal(req())).rejects.toMatchObject({ publicCode: 'personal-unavailable' });
    expect(launcher.plans).toHaveLength(0);
  });

  it('REQ-SES-010 不同成员与同一成员不同用途永不共用实例', async () => {
    const { pool } = personalSetup();
    const a = await pool.acquirePersonal(req());
    const a2 = await pool.acquirePersonal(req());
    const b = await pool.acquirePersonal(req({ memberId: M2 }));
    const c = await pool.acquirePersonal(req({ purpose: 'research' }));
    expect(a2.instanceId).toBe(a.instanceId);
    expect(new Set([a.instanceId, b.instanceId, c.instanceId]).size).toBe(3);
  });

  it('REQ-TEN-001 个人宿主按租户固定，换租户先回收并轮换标注密钥', async () => {
    const { pool, personalHosts, personalStore } = personalSetup({}, { 'runtime-dsh-p1': '1.0.0' });
    const a = await pool.acquirePersonal(req());
    const keyBefore = personalHosts.state.get('runtime-dsh-p1')!.keyId;
    expect(personalStore.pins.get('runtime-dsh-p1')?.tenantId).toBe(T1);
    // T2 cannot use the host while T1 runs there.
    await expect(pool.acquirePersonal(req({ tenantId: T2 }))).rejects.toMatchObject({ publicCode: 'personal-capacity' });
    await pool.stopPersonal(T1, a.instanceId);
    await pool.acquirePersonal(req({ tenantId: T2 }));
    expect(personalStore.events).toEqual(['pinned:runtime-dsh-p1:' + T1, 'released:runtime-dsh-p1', 'pinned:runtime-dsh-p1:' + T2]);
    expect(personalHosts.state.get('runtime-dsh-p1')!.keyId).not.toBe(keyBefore);
  });

  it('REQ-TEN-001 为他租户回收宿主前先删除原租户的保留数据，宿主确认清空后才释放登记（安全审查 H1）', async () => {
    const { pool, personalHosts, personalStore } = personalSetup({}, { 'runtime-dsh-p1': '1.0.0' });
    const a = await pool.acquirePersonal(req());
    personalHosts.disks.get(a.instanceId)!.marker = 'A-only';
    await pool.stopPersonal(T1, a.instanceId); // A keeps its data on the only host
    expect(personalHosts.state.get('runtime-dsh-p1')!.retained.has(a.instanceId)).toBe(true);
    await pool.acquirePersonal(req({ tenantId: T2 })); // B is forced onto the same host
    expect(personalHosts.removals).toContainEqual({ id: a.instanceId, keepData: false });
    expect(personalHosts.disks.has(a.instanceId)).toBe(false);
    expect(personalHosts.state.get('runtime-dsh-p1')!.pinned).toBe(T2);
    expect(personalStore.events).toEqual(['pinned:runtime-dsh-p1:' + T1, 'released:runtime-dsh-p1', 'pinned:runtime-dsh-p1:' + T2]);
    expect(personalStore.rows.get(a.instanceId)).toMatchObject({ dataRetained: false });
  });

  it('REQ-TEN-001 回收清除只删保留数据；登记释放失败时被清除的数据不再记为保留（安全复审 NL1、NL3）', async () => {
    const { pool, personalHosts, personalStore } = personalSetup({}, { 'runtime-dsh-p1': '1.0.0' });
    const a = await pool.acquirePersonal(req());
    await pool.stopPersonal(T1, a.instanceId);
    // The wipe goes through the retained-only delete (NL1).
    const retainedOnly: string[] = [];
    const realRetained = personalHosts.removeRetained.bind(personalHosts);
    personalHosts.removeRetained = async (h, id) => {
      retainedOnly.push(id);
      return realRetained(h, id);
    };
    const realRelease = personalStore.release.bind(personalStore);
    personalStore.release = async () => {
      throw new Error('pin-changed');
    };
    await expect(pool.acquirePersonal(req({ tenantId: T2 }))).rejects.toMatchObject({ publicCode: 'personal-capacity' });
    expect(retainedOnly).toEqual([a.instanceId]);
    expect(personalHosts.disks.has(a.instanceId)).toBe(false);
    expect(personalStore.rows.get(a.instanceId)).toMatchObject({ dataRetained: false });
    expect(personalStore.events).toContain(`evicted:${a.instanceId}`);
    expect(personalStore.pins.get('runtime-dsh-p1')?.tenantId).toBe(T1);
    personalStore.release = realRelease;
    // A running instance is refused by the host (409) and never deleted.
    const b = await pool.acquirePersonal(req({ purpose: 'research' }));
    await expect(personalHosts.removeRetained('runtime-dsh-p1', b.instanceId)).rejects.toMatchObject({ code: 'conflict' });
    expect(personalHosts.state.get('runtime-dsh-p1')!.running.has(b.instanceId)).toBe(true);
  });

  it('REQ-TEN-001 过期固定只在宿主确认重启时注销，其他 409 不注销（安全审查 M2）', async () => {
    const { pool, personalHosts, personalStore } = personalSetup({}, { 'runtime-dsh-p1': '1.0.0' });
    const a = await pool.acquirePersonal(req());
    await pool.stopPersonal(T1, a.instanceId);
    const h = personalHosts.state.get('runtime-dsh-p1')!;
    // The host claims another pin but its authenticated state still shows this tenant and the same instance: refused.
    const realLaunch = personalHosts.launch.bind(personalHosts);
    personalHosts.launch = async () => {
      throw new PersonalHostError('conflict', '409 host-pinned-elsewhere', 'host-pinned-elsewhere');
    };
    await expect(pool.acquirePersonal(req({ purpose: 'research' }))).rejects.toMatchObject({ publicCode: 'personal-unavailable' });
    expect(personalStore.events.filter((e) => e.startsWith('unpinned'))).toEqual([]);
    // `exists` is never treated as a stale pin.
    personalHosts.launch = async () => {
      throw new PersonalHostError('unavailable', '409 exists', 'exists');
    };
    await expect(pool.acquirePersonal(req({ purpose: 'research' }))).rejects.toMatchObject({ publicCode: 'personal-unavailable' });
    expect(personalStore.events.filter((e) => e.startsWith('unpinned'))).toEqual([]);
    // The host really restarted (no pin, new instance): the registration is dropped and the placement repeated.
    personalHosts.launch = realLaunch;
    h.pinned = null;
    h.retained.clear();
    h.instance++;
    const b = await pool.acquirePersonal(req({ purpose: 'research' }));
    expect(b.started).toBe(true);
    expect(personalStore.events).toContain('unpinned:runtime-dsh-p1');
    expect(h.pinned).toBe(T1);
  });

  it('REQ-SES-010 冷启动复用停止的实例行与保留数据的宿主', async () => {
    const { pool, personalHosts, personalStore } = personalSetup();
    const a = await pool.acquirePersonal(req());
    const hostId = personalStore.rows.get(a.instanceId)!.hostId;
    personalStore.rows.get(a.instanceId)!.startedAt = new Date(0);
    expect(await pool.stopIdlePersonal()).toBe(1);
    expect(personalHosts.removals.at(-1)).toEqual({ id: a.instanceId, keepData: true });
    expect(personalStore.rows.get(a.instanceId)!.dataRetained).toBe(true);
    const again = await pool.acquirePersonal(req());
    expect(again.instanceId).toBe(a.instanceId);
    expect(personalStore.rows.get(again.instanceId)!.hostId).toBe(hostId);
  });

  it('REQ-SES-010 有进行中回合的实例不被空闲回收', async () => {
    const { pool, personalStore } = personalSetup();
    const a = await pool.acquirePersonal(req());
    personalStore.rows.get(a.instanceId)!.startedAt = new Date(0);
    personalStore.turns.add(a.instanceId);
    expect(await pool.stopIdlePersonal()).toBe(0);
    personalStore.turns.clear();
    personalStore.rows.get(a.instanceId)!.lastTurnEndedAt = new Date();
    expect(await pool.stopIdlePersonal()).toBe(0);
  });

  it('REQ-SES-010 组合变化在空闲后重启且不中断回合', async () => {
    const { pool, personalHosts, personalStore, recovery } = personalSetup();
    const a = await pool.acquirePersonal(req());
    personalStore.turns.add(a.instanceId);
    const b = await pool.acquirePersonal(req({ domainOnly: true }));
    expect(b.instanceId).toBe(a.instanceId); // the session still enters the old composition
    expect(personalStore.rows.get(a.instanceId)!.pending).toBe(true);
    await pool.stopIdlePersonal();
    expect(personalHosts.restarts).toHaveLength(0); // a turn runs: not restarted
    personalStore.turns.clear();
    await pool.stopIdlePersonal();
    expect(personalHosts.restarts).toHaveLength(1);
    expect(personalHosts.restarts[0]!.spec).toBeDefined(); // the new typed launch: the host re-runs create's checks (N4)
    expect(personalStore.rows.get(a.instanceId)!.pending).toBe(false);
    expect(recovery).toEqual([`recovering:${a.instanceId}`, `recovered:${a.instanceId}`]);
  });

  it('REQ-SES-010 运行中换内核版本不原地重启，丢弃保留数据并在新版本宿主上重新放置（内核复审）', async () => {
    const hosts = { 'runtime-dsh-p1': '1.0.0', 'runtime-dsh-p2': '2.0.0' };
    // An open session: the new version is pending, then the idle loop stops (data dropped) instead of restarting.
    const s1 = personalSetup({}, hosts);
    const a = await s1.pool.acquirePersonal(req());
    expect(s1.personalStore.rows.get(a.instanceId)!.hostId).toBe('runtime-dsh-p1');
    const same = await s1.pool.acquirePersonal(req({ kernelVersion: '2.0.0' }));
    expect(same.instanceId).toBe(a.instanceId);
    await s1.pool.stopIdlePersonal();
    expect(s1.personalHosts.restarts).toHaveLength(0);
    expect(s1.personalHosts.removals).toContainEqual({ id: a.instanceId, keepData: false });
    const next = await s1.pool.acquirePersonal(req({ kernelVersion: '2.0.0' }));
    expect(next.started).toBe(true);
    expect(next.instanceId).not.toBe(a.instanceId);
    expect(s1.personalStore.rows.get(next.instanceId)!.hostId).toBe('runtime-dsh-p2');
    // No session left on the running instance: replaced at once, never restarted in place.
    const s2 = personalSetup({}, hosts);
    const b = await s2.pool.acquirePersonal(req());
    await s2.pool.release(T1, b.instanceId);
    const c = await s2.pool.acquirePersonal(req({ kernelVersion: '2.0.0' }));
    expect(c.started).toBe(true);
    expect(c.instanceId).not.toBe(b.instanceId);
    expect(s2.personalHosts.restarts).toHaveLength(0);
    expect(s2.personalHosts.removals).toContainEqual({ id: b.instanceId, keepData: false });
    expect(s2.personalStore.rows.get(b.instanceId)).toMatchObject({ dataRetained: false });
    expect(s2.personalStore.rows.get(c.instanceId)!.hostId).toBe('runtime-dsh-p2');
  });

  it('REQ-SES-010 停止且保留数据的旧版本实例不被新版本复用（内核复审）', async () => {
    const { pool, personalHosts, personalStore } = personalSetup({}, { 'runtime-dsh-p1': '1.0.0', 'runtime-dsh-p2': '2.0.0' });
    const a = await pool.acquirePersonal(req());
    await pool.stopPersonal(T1, a.instanceId);
    expect(personalStore.rows.get(a.instanceId)!.dataRetained).toBe(true);
    const b = await pool.acquirePersonal(req({ kernelVersion: '2.0.0' }));
    expect(b.instanceId).not.toBe(a.instanceId);
    expect(personalStore.rows.get(b.instanceId)!.hostId).toBe('runtime-dsh-p2');
    expect(personalHosts.restarts).toHaveLength(0);
  });

  it('REQ-SES-010 同版本组合变化重启后实例的启动计划更新为待生效计划（内核复审）', async () => {
    const { pool, personalStore } = personalSetup();
    const a = await pool.acquirePersonal(req());
    const planOf = (id: string) => (pool as unknown as { live: Map<string, { plan: unknown; personal?: { pending?: { plan: unknown } } }> }).live.get(id);
    const before = planOf(a.instanceId)!.plan;
    personalStore.turns.add(a.instanceId); // a turn runs: the change stays pending until the idle loop
    await pool.acquirePersonal(req({ domainOnly: true }));
    expect(personalStore.rows.get(a.instanceId)!.pending).toBe(true);
    const pendingPlan = planOf(a.instanceId)!.personal!.pending!.plan;
    expect(pendingPlan).toBeDefined();
    personalStore.turns.clear();
    await pool.stopIdlePersonal();
    expect(planOf(a.instanceId)!.plan).toBe(pendingPlan);
    expect(planOf(a.instanceId)!.plan).not.toBe(before);
  });

  it('REQ-SES-010 新会话在没有进行中回合时先以新组合重启实例再进入（规格 042 2026-11-23）', async () => {
    const { pool, personalHosts, personalStore, recovery, logs } = personalSetup();
    const a = await pool.acquirePersonal(req());
    // An open session without a running turn: the new session applies the change before it opens.
    const b = await pool.acquirePersonal(req({ domainOnly: true }));
    expect(b.instanceId).toBe(a.instanceId);
    expect(b.started).toBe(true);
    expect(personalHosts.restarts).toHaveLength(1);
    expect(personalStore.rows.get(a.instanceId)!.pending).toBe(false);
    expect(recovery).toEqual([`recovering:${a.instanceId}`, `recovered:${a.instanceId}`]);
    expect(logs.find((e) => e.event === 'instance.apply-pending')).toMatchObject({ instanceId: a.instanceId });
    expect(await pool.acquirePersonal(req({ domainOnly: true }))).toMatchObject({ instanceId: a.instanceId, started: false });
    expect(personalHosts.restarts).toHaveLength(1); // same composition: no further restart
  });

  it('REQ-SES-010 新会话时立即重启失败即 503，不回退到旧组合（规格 042 2026-11-23）', async () => {
    const { pool, personalHosts } = personalSetup();
    await pool.acquirePersonal(req());
    personalHosts.restart = async () => {
      throw new Error('synthetic restart failure');
    };
    await expect(pool.acquirePersonal(req({ domainOnly: true }))).rejects.toMatchObject({ publicCode: 'personal-unavailable' });
  });

  it('REQ-SES-010 回合状态未知时新会话不重启实例，组合保持待生效（规格 042 2026-11-23）', async () => {
    const { pool, personalHosts, personalStore } = personalSetup();
    const a = await pool.acquirePersonal(req());
    personalStore.idleState = async () => {
      throw new Error('db down');
    };
    const b = await pool.acquirePersonal(req({ domainOnly: true }));
    expect(b.started).toBe(false);
    expect(personalHosts.restarts).toHaveLength(0);
    expect(personalStore.rows.get(a.instanceId)!.pending).toBe(true);
  });

  it('REQ-SES-010 以新参数重启重新执行 create 的全部核对', async () => {
    const { pool, personalHosts } = personalSetup();
    const a = await pool.acquirePersonal(req());
    await pool.restartPersonal(T1, a.instanceId, 'admin');
    expect(personalHosts.restarts.at(-1)).toMatchObject({ id: a.instanceId, spec: { instanceId: a.instanceId, tenantId: T1, memberId: M1 } });
    await expect(pool.restartPersonal(T2, a.instanceId, 'admin')).rejects.toMatchObject({ code: 'not-found' });
  });

  it('REQ-SES-010 每成员与每租户名额超出即 429 且不挤占', async () => {
    const { pool, personalStore, personalHosts } = personalSetup({ personalHostCapacity: 10 });
    personalStore.settings.memberMax = 2;
    await pool.acquirePersonal(req());
    await pool.acquirePersonal(req({ purpose: 'research' }));
    await expect(pool.acquirePersonal(req({ purpose: 'qc_audit' }))).rejects.toMatchObject({ publicCode: 'personal-instance-limit' });
    personalStore.settings.memberMax = 20;
    personalStore.settings.tenantMax = 3;
    await pool.acquirePersonal(req({ memberId: M2 }));
    await expect(pool.acquirePersonal(req({ memberId: M2, purpose: 'research' }))).rejects.toMatchObject({ publicCode: 'personal-instance-limit' });
    expect(personalHosts.removals).toHaveLength(0); // nothing running was stopped
    expect(pool.personalRefusals(T1)).toEqual({ 'personal-instance-limit': 2 });
  });

  it('REQ-SES-010 宿主容量不足即 429 personal-capacity', async () => {
    const { pool } = personalSetup({ personalHostCapacity: 1 }, { 'runtime-dsh-p1': '1.0.0' });
    await pool.acquirePersonal(req());
    await expect(pool.acquirePersonal(req({ memberId: M2 }))).rejects.toMatchObject({ publicCode: 'personal-capacity', status: 429 });
  });

  it('REQ-SES-010 固定竞争 409 时重选一次，仍失败即 429', async () => {
    const one = personalSetup();
    one.personalHosts.pinConflicts = 1;
    const a = await one.pool.acquirePersonal(req());
    expect(one.personalStore.rows.get(a.instanceId)!.hostId).toBe('runtime-dsh-p2');
    const two = personalSetup();
    two.personalHosts.pinConflicts = 2;
    await expect(two.pool.acquirePersonal(req())).rejects.toMatchObject({ publicCode: 'personal-capacity' });
  });

  it('REQ-SES-010 冷启动超时返回 503', async () => {
    const { pool, personalHosts } = personalSetup({ personalStartTimeoutMs: 50 });
    personalHosts.hang = true;
    await expect(pool.acquirePersonal(req())).rejects.toMatchObject({ publicCode: 'personal-start-timeout', status: 503 });
  });

  it('REQ-SES-010 宿主数据预算超出即拒绝挂载，保留数据按 LRU 驱逐且会话标记中断', async () => {
    const { pool, personalStore, personalHosts } = personalSetup({}, { 'runtime-dsh-p1': '1.0.0' }, 1024);
    const a = await pool.acquirePersonal(req());
    const b = await pool.acquirePersonal(req({ purpose: 'research' }));
    for (const id of [a.instanceId, b.instanceId]) personalStore.rows.get(id)!.startedAt = new Date(0);
    await pool.stopIdlePersonal();
    personalStore.rows.get(b.instanceId)!.updatedAt = new Date(Date.now() + 1000);
    // A third instance does not fit the 1024 MiB budget beside two retained 512 MiB instances: the oldest goes.
    await pool.acquirePersonal(req({ purpose: 'qc_audit' }));
    expect(personalStore.events).toContain(`evicted:${a.instanceId}`);
    expect(personalHosts.removals).toContainEqual({ id: a.instanceId, keepData: false });
    expect(personalStore.rows.get(b.instanceId)!.dataRetained).toBe(true);
  });

  it('NFR-SEC-008 未设置允许开发形态时开发形态宿主不被使用', async () => {
    const { pool, personalHosts } = personalSetup({ personalAllowDevForm: false });
    await expect(pool.acquirePersonal(req())).rejects.toMatchObject({ publicCode: 'personal-unavailable' });
    for (const h of personalHosts.state.values()) h.form = 'production';
    await expect(pool.acquirePersonal(req())).resolves.toMatchObject({ started: true });
  });

  it('REQ-SES-010 空间路由对账不排空个人实例（按成员路由，空间配置变化以待应用组合生效）', async () => {
    const { pool, store } = personalSetup();
    const mine = await pool.acquirePersonal(req());
    await pool.reconcileRoutes(T1, new Set());
    expect(store.rows.get(mine.instanceId)!.status).toBe('ready');
  });

  it('REQ-SES-010 存量共享实例会话运行到关闭后排空', async () => {
    const { pool, store } = personalSetup();
    const shared = await pool.acquire(T1, '1.0.0', profile);
    await pool.reconcileRoutes(T1, new Set());
    expect(store.rows.get(shared.instanceId)!.status).toBe('draining');
    await pool.release(T1, shared.instanceId);
    expect(store.rows.get(shared.instanceId)!.status).toBe('stopped');
  });

  it('REQ-SES-001 试跑会话仍在试跑池', async () => {
    const { pool, launcher, personalHosts } = personalSetup();
    await pool.acquire(T1, '1.0.0', profile, 'trial');
    expect(launcher.plans).toHaveLength(1);
    expect(personalHosts.launches).toHaveLength(0);
  });
});

// ── Spec 040: the restart path invariant (design 3.4) ─────────────────────────────────────────────────────────
describe('REQ-KER-011 重启路径不变式（规格 040 设计 3.4）', () => {
  const V = '1.0.0';
  const base = [{ id: 'fake-base', bundle: '@fake/base', enabled: true }];
  const exe = { sha256: 'e'.repeat(64), label: 'exe', root: { name: '@guling-fixture/exe', version: '1.0.0' }, executableStatic: true, hasSkills: false, skills: [], packages: [{ name: '@guling-fixture/exe', version: '1.0.0', integrity: 'x', hasInstallScript: false }], referenceRows: { [V]: { personal: [{ id: 'fx-exe', bundle: '@guling-fixture/exe', enabled: true }] } }, kernelVersions: [V] };
  /** The pool with the real preparation pipeline over an in-memory record store and preparing stand-in hosts. */
  function pipelineSetup() {
    const s = personalSetup();
    const calls: string[] = [];
    const generations = new Map<number, string[]>();
    const hosts = s.personalHosts as unknown as Record<string, unknown>;
    hosts.prepare = async (_h: string, id: string, r: { generation: number; runs: { args: string[] }[] }) => {
      calls.push(`prepare g${r.generation}`);
      const installed = r.runs.filter((x) => x.args[0] === 'add').map((x) => x.args[1]!);
      generations.set(r.generation, installed);
      return { exit: 0, ms: 1, served: installed.map((n) => ({ name: n.slice(0, n.lastIndexOf('@')), version: n.slice(n.lastIndexOf('@') + 1) })), present: ['package.json'], report: '' };
    };
    hosts.verify = async (_h: string, _id: string, r: { generation: number }) => {
      calls.push(`verify g${r.generation}`);
      const rows = [...base, ...(generations.get(r.generation) ?? []).map((n) => ({ id: 'fx-exe', bundle: n.slice(0, n.lastIndexOf('@')), enabled: true }))];
      return { code: 0, stdout: JSON.stringify(rows), ms: 1 };
    };
    hosts.rebuild = async () => void calls.push('rebuild');
    hosts.workspaceOp = async (_h: string, _id: string, op: string) => (calls.push(`ws:${op}`), { dir: '.guling-quarantine-t', moved: 0, gitConfigs: 0, removedKeys: 0, fallbackDirs: 0 });
    hosts.dropGenerations = async () => undefined;
    const records: PreparationRecord[] = [];
    const store: PreparationStore = {
      insert: async (r) => void records.push({ ...r, outcome: 'preparing', failureCode: null, finishedAt: null, durationMs: null, quarantine: null }),
      finish: async (_t, id, patch) => void Object.assign(records.find((x) => x.id === id)!, { outcome: patch.outcome, failureCode: patch.failureCode ?? null }),
      latestOk: async (_t, id) => records.filter((r) => r.instanceId === id && r.outcome === 'ok').at(-1),
      latest: async (_t, id) => records.filter((r) => r.instanceId === id).at(-1),
      maxGeneration: async (_t, id) => Math.max(0, ...records.filter((r) => r.instanceId === id).map((r) => r.generation)),
      attemptsOf: async (_t, id, g) => records.filter((r) => r.instanceId === id && r.generation === g).length,
      setInstanceProfile: async () => undefined,
      interruptSessions: async () => [],
      prune: async () => undefined,
    };
    const adapter = s.pool as unknown as { kernels: MemoryKernels };
    adapter.kernels.adapter.acceptPersonal = true;
    (adapter.kernels.adapter as unknown as { profilePreparation: ProfilePreparation }).profilePreparation = {
      addCommand: (p) => ({ entry: 'k', args: ['add', `${p.name}@${p.version}`] }),
      bootstrapCommand: () => ({ entry: 'k', args: ['bootstrap'] }),
      verifyCommand: () => ({ entry: 'k', args: ['verify'] }),
      buildCommand: () => ({ entry: 'k', args: ['build'] }),
      engineIncompatible: () => false,
      layout: { profileDir: 'profiles/acp', readOnlyEntries: [{ name: 'package.json', kind: 'file' }], emptyProfileEntries: ['package.json'], homePatch: 'p.yml' },
      skillRoots: { dshHome: 'skills', agentsHome: 'skills' },
      parseRowList: (o) => JSON.parse(o) as never,
      baseRows: () => base.map((r) => ({ ...r })),
      // Spec 050: the kernel's row-package check (nothing restricted here) and scope.
      restrictedPluginRows: () => [],
      kernelScopePackage: (n) => n.startsWith('@deepseek-ai/'),
    };
    const pipeline = new PreparationPipeline({ hosts: s.personalHosts, store, audit: { record: () => undefined }, clock: { now: () => new Date() } });
    (s.pool as unknown as { preparation: PreparationPipeline }).preparation = pipeline;
    return { ...s, calls, records };
  }

  it('REQ-KER-011 崩溃恢复只用当前挂载的组合与代', async () => {
    const { pool, personalHosts, personalStore, calls, recovery } = pipelineSetup();
    const a = await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [exe] }));
    expect(calls).toEqual(['prepare g1', 'verify g1']);
    expect(personalHosts.launches.at(-1)?.profile?.generation).toBe(1);
    // A new composition without the archive is only marked pending while a turn runs on the instance.
    personalStore.turns.add(a.instanceId);
    await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [] }));
    // Crash: recovery restarts in place with the mounted composition and generation — no pipeline, no pending spec.
    personalHosts.state.get([...personalHosts.state.keys()].find((h) => personalHosts.state.get(h)!.running.has(a.instanceId))!)!.running.get(a.instanceId)!.crash();
    await expect.poll(() => recovery.filter((r) => r.startsWith('recovered:'))).toHaveLength(1);
    expect(personalHosts.restarts).toEqual([{ id: a.instanceId, spec: undefined }]);
    expect(calls).toEqual(['prepare g1', 'verify g1']);
  });

  it('REQ-PLG-004 启动前复核代中归档的可见性与撤回清单，崩溃恢复同样复核', async () => {
    const { pool, personalHosts, recovery, logs } = pipelineSetup();
    const asked: number[] = [];
    let admissible = true;
    (pool as unknown as { preparation: { admissible: (t: string, i: string, g: number) => Promise<boolean> } }).preparation.admissible = async (_t, _i, g) => (asked.push(g), admissible);
    const a = await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [exe] }));
    expect(asked).toEqual([1]);
    // The archive is revoked meanwhile: crash recovery checks the mounted generation and does not restart it.
    admissible = false;
    personalHosts.state.get([...personalHosts.state.keys()].find((h) => personalHosts.state.get(h)!.running.has(a.instanceId))!)!.running.get(a.instanceId)!.crash();
    await expect.poll(() => logs.some((e) => e.event === 'instance.recover-gave-up')).toBe(true);
    expect(asked.filter((g) => g === 1).length).toBeGreaterThanOrEqual(2);
    expect(personalHosts.restarts).toEqual([]);
    expect(recovery.filter((r) => r.startsWith('recovered:'))).toHaveLength(0);
  });

  it('REQ-KER-011 待生效组合移除可执行归档后的崩溃恢复先重建再启动', async () => {
    const { pool, personalHosts, personalStore, calls, recovery, records } = pipelineSetup();
    const a = await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [exe] }));
    personalStore.turns.add(a.instanceId); // busy: the change stays pending
    await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [] }));
    personalHosts.state.get([...personalHosts.state.keys()].find((h) => personalHosts.state.get(h)!.running.has(a.instanceId))!)!.running.get(a.instanceId)!.crash();
    await expect.poll(() => recovery.filter((r) => r.startsWith('recovered:'))).toHaveLength(1);
    // After recovery the pending composition (the executable archive left) is applied through the pipeline: the homes
    // are rebuilt and the workspace quarantined before anything starts again.
    const launchesBefore = personalHosts.launches.length;
    await pool.restartPersonal(T1, a.instanceId, 'composition');
    await expect.poll(() => personalHosts.launches.length).toBe(launchesBefore + 1);
    expect(calls.slice(2)).toEqual(['rebuild', 'ws:quarantine', 'prepare g2', 'verify g2']);
    expect(records.at(-1)).toMatchObject({ generation: 2, rebuilt: true, rebuildReason: 'executable-left', outcome: 'ok' });
    expect(personalHosts.launches.at(-1)?.profile?.generation).toBe(2);
  });

  it('REQ-SES-010 安装后繁忙时开会话、再卸载后立即重启：重启的组合不含该插件（规格 042 T013）', async () => {
    const { pool, personalStore, personalHosts, calls, records } = pipelineSetup();
    const a = await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [] }));
    // Installed meanwhile; a session opened while the instance is busy only marks the composition pending.
    personalStore.turns.add(a.instanceId);
    await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [exe] }));
    expect(pool.pendingAcquire(a.instanceId)?.plugins).toEqual([exe]);
    expect(personalStore.rows.get(a.instanceId)?.pending).toBe(true);
    // Uninstalled (or disabled in the space) before the member's restart: the recomputed set equals the running one.
    await pool.refreshPersonalComposition(T1, a.instanceId, async (x) => ({ ...x, plugins: [] }));
    expect(pool.pendingAcquire(a.instanceId)).toBeUndefined();
    expect(personalStore.rows.get(a.instanceId)?.pending).toBe(false);
    const launchesBefore = personalHosts.launches.length;
    await pool.restartPersonal(T1, a.instanceId, 'member');
    await expect.poll(() => personalHosts.launches.length).toBe(launchesBefore + 1);
    expect(records.filter((r) => r.outcome === 'ok').every((r) => r.plugins.length === 0)).toBe(true);
    expect(calls.some((c) => c.startsWith('rebuild'))).toBe(false);
  });

  it('REQ-SES-010 会话开启时插件集回到运行中的组合即清除待生效组合（规格 042 T013）', async () => {
    const { pool, personalStore } = pipelineSetup();
    const a = await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [] }));
    personalStore.turns.add(a.instanceId); // busy: the change stays pending
    await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [exe] }));
    expect(personalStore.rows.get(a.instanceId)?.pending).toBe(true);
    await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [] }));
    expect(pool.pendingAcquire(a.instanceId)).toBeUndefined();
    expect(personalStore.rows.get(a.instanceId)?.pending).toBe(false);
  });

  it('REQ-PLG-004 立即重启重算组合时滤掉与内核版本不兼容的插件（规格 042 T013）', async () => {
    const { pool, personalStore } = pipelineSetup();
    const a = await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [] }));
    const incompatible = { ...exe, sha256: 'f'.repeat(64), kernelVersions: ['9.9.9'] };
    await pool.refreshPersonalComposition(T1, a.instanceId, async (x) => ({ ...x, plugins: [incompatible] }));
    expect(pool.pendingAcquire(a.instanceId)).toBeUndefined();
    expect(personalStore.rows.get(a.instanceId)?.pending).not.toBe(true);
    // A compatible archive next to it is kept and only it.
    await pool.refreshPersonalComposition(T1, a.instanceId, async (x) => ({ ...x, plugins: [incompatible, exe] }));
    expect(pool.pendingAcquire(a.instanceId)?.plugins).toEqual([exe]);
  });

  it('REQ-SES-010 宿主拒绝插件集（非开发形态）时保留成员的实例数据', async () => {
    const { pool, personalHosts, personalStore, logs } = pipelineSetup();
    const a = await pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [] }));
    await pool.stopPersonal(T1, a.instanceId);
    (pool as unknown as { pluginsOnHost: (h: string) => Promise<boolean> }).pluginsOnHost = async () => false;
    await expect(pool.acquirePersonal(req({ capabilityPolicy: 'personal', plugins: [exe] }))).rejects.toMatchObject({ publicCode: 'plugin-set-unavailable' });
    expect(logs.some((e) => e.event === 'instance.plugins-refused-on-host')).toBe(true);
    expect(personalHosts.removals.at(-1)).toEqual({ id: a.instanceId, keepData: true });
    expect(personalStore.rows.get(a.instanceId)?.dataRetained).toBe(true);
  });
});
