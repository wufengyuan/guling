// Spec 024 AC21 / AC33 (ADR-0044, coordinator decisions 5, 7, 8): the executor pool — keyed by tenant, space, kernel
// version and execution model route (evaluation runs separately), only on the tenant-pinned executor host, 503 without room.
import { describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { executorPoolKey, RuntimePool, hostClassOf, type SupervisorClient, type Verdict } from '../src/index.ts';
import { MemoryInstances, MemoryKernels, MemoryLauncher } from './runtime-fakes.ts';

class Sup implements SupervisorClient {
  instance = 1;
  async verify(): Promise<Verdict> {
    return { clean: true, processCount: 1, residualCgroups: 0, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: String(this.instance), observedAt: new Date().toISOString() };
  }
}

class ExecLauncher extends MemoryLauncher {
  hostOf = new Map<string, string>();
  sups = new Map<string, Sup>();
  recycles: string[] = [];
  work: string[] = [];
  purged: { host: string; keep: number; keepNewerThanMs: number }[] = [];
  override async launch(host: string, plan: Parameters<MemoryLauncher['launch']>[1]) {
    this.hostOf.set(plan.instanceId, host);
    return super.launch(host, plan);
  }
  async recycle(host: string) {
    this.recycles.push(host);
    if ((await this.list()).some((id) => this.hostOf.get(id) === host)) throw new Error('409 instances-running');
    this.sups.get(host)!.instance++;
  }
  executorWork = {
    prepare: async (host: string, t: string, e: string, input: { instructions: string; rootMarker: string }) => (this.work.push(`${host}|${t}|${e}|${input.instructions.length > 0}`), `/var/lib/guling/executor-work/${t}/${e}`),
    remove: async () => undefined,
    purge: async (host: string, keep: readonly unknown[], keepNewerThanMs: number) => (this.purged.push({ host, keep: keep.length, keepNewerThanMs }), 0),
  };
}

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const S1 = '33333333-3333-4333-8333-333333333333';
const S2 = '44444444-4444-4444-8444-444444444444';
const profile = (model: string) => KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: model }], defaultModel: model } });

function setup(o: { executor?: boolean; max?: number } = {}) {
  const kernels = new MemoryKernels();
  kernels.executor = o.executor ?? true;
  const launcher = new ExecLauncher();
  const supervisors = new Map<string, Sup>(kernels.hosts().filter((h) => h.hostClass === 'executor' || h.hostClass === 'nonprod').map((h) => [h.host, new Sup()]));
  launcher.sups = supervisors;
  const store = new MemoryInstances();
  const pool = new RuntimePool({ store, launcher, kernels, supervisors }, { maxSessionsPerInstance: 2, recyclePollMs: 1, recycleTimeoutMs: 200, executorMaxInstances: o.max ?? 2 });
  const acquire = (tenantId: string, spaceId: string, model: string, evalRunId?: string) => pool.acquireExecutor({ tenantId, spaceId, kernelVersion: '1.0.0', profile: profile(model), model, ...(evalRunId === undefined ? {} : { evalRunId }) });
  return { pool, store, launcher, acquire };
}

describe('REQ-KER-003 执行者池（AC21）', () => {
  it('REQ-KER-003 执行者池按租户、空间、内核版本与执行模型路由取得实例，名额满即 503', async () => {
    const { acquire, store, launcher } = setup({ max: 3 });
    const a = await acquire(T1, S1, 'local-exec');
    const b = await acquire(T1, S1, 'local-exec');
    expect(b.instanceId).toBe(a.instanceId);
    expect(a.host).toBe('http://rh-exec-1.0.0');
    expect(a.routing).toBe('per-session');
    // Another space or another model: another instance (never shared across spaces, review M4).
    expect((await acquire(T1, S2, 'local-exec')).instanceId).not.toBe(a.instanceId);
    expect((await acquire(T1, S1, 'other-exec')).instanceId).not.toBe(a.instanceId);
    const rows = [...store.rows.values()];
    expect(rows.every((r) => r.instanceClass === 'executor' && r.trial === false && r.executorRouting === 'per-session')).toBe(true);
    expect([...launcher.hostOf.values()].every((h) => h === 'http://rh-exec-1.0.0')).toBe(true);
    // The tenant's cap (EXECUTOR_POOL_MAX_INSTANCES = 3 here): a fourth instance is 503 executor-unavailable.
    await expect(acquire(T1, S2, 'other-exec')).rejects.toMatchObject({ status: 503, publicCode: 'executor-unavailable' });
  });

  it('REQ-KER-003 共享/评测父会话的执行者也必须在执行者池', async () => {
    const { acquire, store } = setup();
    const space = await acquire(T1, S1, 'local-exec');
    const evalRun = await acquire(T1, S1, 'local-exec', 'run-1');
    expect(evalRun.instanceId).not.toBe(space.instanceId);
    expect(executorPoolKey(S1, 'local-exec', 'run-1')).toBe(`executor:${S1}:local-exec:eval:run-1`);
    expect(hostClassOf(executorPoolKey(S1, 'm'))).toBe('executor');
    expect([...store.rows.values()].every((r) => r.instanceClass === 'executor')).toBe(true);
  });

  it('REQ-KER-003 没有执行者宿主时 503，从不回退到其他类别的宿主', async () => {
    const { acquire, store } = setup({ executor: false });
    await expect(acquire(T1, S1, 'local-exec')).rejects.toMatchObject({ status: 503, publicCode: 'executor-unavailable' });
    expect(store.rows.size).toBe(0);
  });

  it('REQ-KER-003 执行者宿主按租户固定：仍有其他租户的实例时 503，空闲时回收后才改固定', async () => {
    const { acquire, pool, launcher } = setup();
    const a = await acquire(T1, S1, 'local-exec');
    expect(launcher.recycles).toEqual(['http://rh-exec-1.0.0']);
    await expect(acquire(T2, S1, 'local-exec')).rejects.toMatchObject({ publicCode: 'executor-unavailable' });
    await pool.release(T1, a.instanceId);
    await pool.stopIdleTrials(); // not idle long enough yet: still pinned to T1
    await expect(acquire(T2, S1, 'local-exec')).rejects.toMatchObject({ publicCode: 'executor-unavailable' });
  });

  it('REQ-KER-003 执行者工作目录只经执行者宿主建立，清理按未结束清单调用每个执行者宿主', async () => {
    const { acquire, pool, launcher } = setup();
    const a = await acquire(T1, S1, 'local-exec');
    expect(await pool.prepareExecutorWork(a.instanceId, T1, 'e1', { instructions: '固定', rootMarker: '.guling-root' })).toBe(`/var/lib/guling/executor-work/${T1}/e1`);
    await expect(pool.prepareExecutorWork(a.instanceId, T2, 'e1', { instructions: '固定', rootMarker: '.guling-root' })).rejects.toMatchObject({ publicCode: 'executor-unavailable' });
    // 4.10a re-review 4: an age, never an absolute time (each host computes the cutoff from its own clock).
    await pool.purgeExecutorWork([{ tenantId: T1, executorId: 'e1' }], 60_000);
    expect(launcher.purged).toEqual([{ host: 'http://rh-exec-1.0.0', keep: 1, keepNewerThanMs: 60_000 }, { host: 'http://rh-exec-2.0.0', keep: 1, keepNewerThanMs: 60_000 }]);
  });
});
