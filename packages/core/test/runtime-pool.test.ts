import { afterEach, describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { RuntimePool } from '../src/index.ts';
import { HangableAdapter, MemoryInstances, MemoryKernels, MemoryLauncher, TestChannel as TestChannelFor } from './runtime-fakes.ts';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const pools: RuntimePool[] = [];

function setup(options = {}, instanceSecrets?: (id: string, profile: unknown, tenantId: string) => Record<string, string> | Promise<Record<string, string>>) {
  const store = new MemoryInstances();
  const launcher = new MemoryLauncher();
  const kernels = new MemoryKernels();
  const failures: string[] = [];
  const recovery: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const pool = new RuntimePool({ store, launcher, kernels, ...(instanceSecrets ? { instanceSecrets } : {}) }, { maxSessionsPerInstance: 2, backoffMs: [10, 10, 10], healthTimeoutMs: 50, log: (e) => void logs.push(e), ...options });
  pool.onInstanceFailure((_t, id) => void failures.push(id));
  pool.onInstanceRecovery({
    recovering: (_t, id) => void recovery.push(`recovering:${id}`),
    recovered: (_t, id, driver) => void recovery.push(`recovered:${id}:${driver === pool.driverOf(id) ? 'current' : 'stale'}`),
  });
  pools.push(pool);
  return { pool, store, launcher, kernels, failures, recovery, logs };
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
    const t2 = await pool.acquire(T2, '1.0.0', profile, 'trial');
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
    kernels.adapter.resumable = false;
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
