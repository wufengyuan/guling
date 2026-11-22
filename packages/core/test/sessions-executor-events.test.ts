// Spec 024 AC3 / AC10 / AC23 at the session layer: executor results open a parent turn marked `executor`; children are not
// addressable; "停止" and the parent's end cascade to listeners. Shared-instance sessions (the test runner keeps them).
import { testSuite } from '@guling/crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { CredentialService, EventLog, RuntimePool, SessionService, WorkspaceService, type Principal, type TenancyService } from '../src/index.ts';
import { MemoryCredentialStore } from './fakes.ts';
import { MemoryEvents, MemoryFs, MemoryInstances, MemoryInstructions, MemoryKernels, MemoryLauncher, MemorySessions } from './runtime-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const alice: Principal = { tenantId: T, memberId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]) };
let sim: SimModelServer;
const pools: RuntimePool[] = [];
beforeAll(async () => {
  sim = await startSimModel();
});
afterAll(async () => sim.close());
afterEach(async () => {
  for (const p of pools.splice(0)) await p.shutdown();
});

function setup() {
  const pool = new RuntimePool({ store: new MemoryInstances(), launcher: new MemoryLauncher(), kernels: new MemoryKernels() }, { backoffMs: [10] });
  pools.push(pool);
  const sessions = new MemorySessions();
  const events = new MemoryEvents();
  const tenancy = { assertCanEnterSpace: async () => undefined, principal: async () => alice } as unknown as TenancyService;
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'K', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const svc = new SessionService({
    pool,
    kernels: new MemoryKernels(),
    tenancy,
    workspace: new WorkspaceService('/data/ws', new MemoryFs(), new MemoryInstructions()),
    credentials: new CredentialService(new MemoryCredentialStore(), testSuite()),
    store: sessions,
    events: new EventLog(events),
    audit: { record: () => undefined },
    config: { profileFor: async () => profile, kernelVersionFor: async () => '1.0.0', credentialHeader: 'x-guling-session', maxQueuedPrompts: 2 },
  });
  return { svc, sessions, events };
}

describe('REQ-SES-006 执行者结果与回合（AC23）', () => {
  it('REQ-SES-006 执行者结果在个人实例父会话中开启回合且标记来源', async () => {
    const { svc, events } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    // The turn opened by the executor's result is marked `executor` while it runs (the tool bus and the server refuse
    // delegation and approvals in it); the model answers late so the running turn can be observed.
    expect(await svc.deliver(T, s.id, '[古灵执行者 #1] 结果：[[wait:400]] [[say:执行者结果已收到]]', 'executor', { executorId: '00000000-0000-4000-8000-0000000000e1', mode: 'C' })).toBe(true);
    await expect.poll(() => svc.turnOf(s.id)?.origin, { interval: 5 }).toBe('executor');
    const msg = events.rows.find((e) => e.type === 'user.message')!;
    expect(msg.payload).toEqual({ text: '[古灵执行者 #1] 结果：[[wait:400]] [[say:执行者结果已收到]]', origin: 'executor', executorId: '00000000-0000-4000-8000-0000000000e1', mode: 'C' });
    await expect.poll(() => svc.turnOf(s.id), { timeout: 5000 }).toBeUndefined();
    void events;
  });

  it('REQ-SES-006 子会话不可寻址、不出现在列表中，取消级联到监听者', async () => {
    const { svc, sessions } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const child = await sessions.insert({ id: crypto.randomUUID(), tenantId: T, spaceId: SPACE, memberId: alice.memberId, instanceId: s.instanceId, purpose: 'clinical', preset: null, parentSessionId: s.id });
    await expect(svc.get(alice, child.id)).rejects.toMatchObject({ status: 404 });
    expect((await svc.list(alice)).map((x) => x.id)).toEqual([s.id]);
    expect(await svc.deliver(T, child.id, 'x', 'executor')).toBe(false);
    const cancelled: string[] = [];
    svc.onSessionCancelled((_t, id) => void cancelled.push(id));
    await svc.cancel(alice, s.id);
    expect(cancelled).toEqual([s.id]);
  });
});
