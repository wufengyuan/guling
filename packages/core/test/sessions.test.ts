import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { CredentialService, EventLog, RuntimePool, SessionService, WorkspaceService, type Principal, type TenancyService } from '../src/index.ts';
import { MemoryCredentialStore } from './fakes.ts';
import { MemoryEvents, MemoryFs, MemoryInstances, MemoryInstructions, MemoryKernels, MemoryLauncher, MemorySessions } from './runtime-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const alice: Principal = { tenantId: T, memberId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]) };
const bob: Principal = { ...alice, memberId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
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
  const launcher = new MemoryLauncher();
  const pool = new RuntimePool({ store: new MemoryInstances(), launcher, kernels: new MemoryKernels() }, { backoffMs: [10] });
  pools.push(pool);
  const credStore = new MemoryCredentialStore();
  const sessions = new MemorySessions();
  const events = new MemoryEvents();
  const tenancy = { assertCanEnterSpace: async (p: Principal, s: string) => { if (!p.spaceRoles.has(s)) throw Object.assign(new Error('no'), { status: 403 }); } } as unknown as TenancyService;
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'K', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const svc = new SessionService({
    pool,
    kernels: new MemoryKernels(),
    tenancy,
    workspace: new WorkspaceService('/data/ws', new MemoryFs(), new MemoryInstructions()),
    credentials: new CredentialService(credStore),
    store: sessions,
    events: new EventLog(events),
    config: { profileFor: async () => profile, kernelVersionFor: async () => '1.0.0', credentialHeader: 'x-guling-session', maxQueuedPrompts: 2 },
  });
  return { svc, launcher, credStore, sessions, events };
}

describe('REQ-SES-004 / REQ-SES-007 会话', () => {
  it('creates, prompts and records kernel events with gap-free sequence numbers', async () => {
    const { svc, events } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await svc.prompt(alice, s.id, '[[say:你好]]');
    await expect.poll(() => events.rows.filter((e) => e.sessionId === s.id).map((e) => e.type)).toContain('turn.end');
    const mine = events.rows.filter((e) => e.sessionId === s.id);
    expect(mine.map((e) => e.seq)).toEqual(mine.map((_, i) => i + 1));
    expect(mine.find((e) => e.type === 'message.delta')?.payload.text).toBe('你好');
  });

  it("hides other members' sessions as not found", async () => {
    const { svc } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await expect(svc.get(bob, s.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.prompt(bob, s.id, 'x')).rejects.toMatchObject({ status: 404 });
    expect((await svc.list(bob)).length).toBe(0);
  });

  it('bounds the per-session queue', async () => {
    const { svc } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await svc.prompt(alice, s.id, '[[say:1]]');
    await svc.prompt(alice, s.id, '[[say:2]]');
    await expect(svc.prompt(alice, s.id, '[[say:3]]')).rejects.toMatchObject({ status: 429 });
  });

  it('rolls back completely when the runtime is unavailable', async () => {
    const { svc, launcher, sessions } = setup();
    launcher.failNext = true;
    await expect(svc.create(alice, { spaceId: SPACE, purpose: 'clinical' })).rejects.toMatchObject({ status: 503 });
    expect([...sessions.rows.values()].filter((r) => r.status !== 'closed')).toEqual([]);
  });

  it('rejects entering a space the member does not belong to', async () => {
    const { svc } = setup();
    await expect(svc.create(alice, { spaceId: '44444444-4444-4444-8444-444444444444', purpose: 'clinical' })).rejects.toMatchObject({ status: 403 });
  });
});

describe('NFR-SEC-002 会话凭据随会话失效', () => {
  it('closing revokes the credential', async () => {
    const { svc, credStore } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    expect([...credStore.rows.values()].filter((r) => r.sessionId === s.id && !r.revoked)).toHaveLength(1);
    await svc.close(alice, s.id);
    expect([...credStore.rows.values()].filter((r) => r.sessionId === s.id && !r.revoked)).toHaveLength(0);
    await expect(svc.prompt(alice, s.id, 'x')).rejects.toMatchObject({ status: 409 });
  });

  it('an instance crash interrupts the session, revokes its credential and tells the user', async () => {
    const { svc, launcher, credStore, events, sessions } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    launcher.channels.get(s.instanceId)!.crash();
    await expect.poll(() => sessions.rows.get(s.id)!.status).toBe('interrupted');
    expect([...credStore.rows.values()].filter((r) => r.sessionId === s.id && !r.revoked)).toHaveLength(0);
    expect(events.rows.some((e) => e.sessionId === s.id && e.type === 'session.interrupted')).toBe(true);
  });

  it('expired sessions are closed on access', async () => {
    const { svc, sessions } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    sessions.rows.get(s.id)!.expiresAt = new Date(Date.now() - 1);
    expect((await svc.get(alice, s.id)).status).toBe('closed');
  });
});
