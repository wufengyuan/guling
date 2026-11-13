import { afterEach, describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { RuntimePool } from '../src/index.ts';
import { MemoryInstances, MemoryKernels, MemoryLauncher } from './runtime-fakes.ts';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: 'm' }], defaultModel: 'm' } });
const pools: RuntimePool[] = [];

function setup(options = {}) {
  const store = new MemoryInstances();
  const launcher = new MemoryLauncher();
  const kernels = new MemoryKernels();
  const failures: string[] = [];
  const pool = new RuntimePool({ store, launcher, kernels }, { maxSessionsPerInstance: 2, backoffMs: [10, 10, 10], healthTimeoutMs: 50, ...options });
  pool.onInstanceFailure((_t, id) => void failures.push(id));
  pools.push(pool);
  return { pool, store, launcher, kernels, failures };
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

  it('reports runtime-host failures as unavailable and records the instance as failed', async () => {
    const { pool, launcher, store } = setup();
    launcher.failNext = true;
    await expect(pool.acquire(T1, '1.0.0', profile)).rejects.toMatchObject({ status: 503 });
    expect([...store.rows.values()].map((r) => r.status)).toEqual(['failed']);
  });
});

describe('REQ-SES-002 / NFR-AVL-002 实例故障', () => {
  it('a crashed instance interrupts its sessions and a new instance is started with backoff', async () => {
    const { pool, launcher, store, failures } = setup();
    const a = await pool.acquire(T1, '1.0.0', profile);
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => failures).toEqual([a.instanceId]);
    await expect.poll(() => [...store.rows.values()].filter((r) => r.status === 'ready').length, { timeout: 2000 }).toBe(1);
    expect(store.rows.get(a.instanceId)!.status).toBe('failed');
    expect(launcher.removed).toContain(a.instanceId);
  });

  it('AC2: stops restarting and raises an alert after three failed restarts', async () => {
    const logs: Record<string, unknown>[] = [];
    const { pool, launcher } = setup({ log: (e: Record<string, unknown>) => void logs.push(e) });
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

  it('a hung instance is killed after consecutive failed health checks', async () => {
    const { pool, kernels, failures } = setup({ healthFailuresBeforeKill: 3 });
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
