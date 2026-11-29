import { testSuite } from '@guling/crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { CredentialService, cryptoUnavailable, EventLog, RuntimePool, SessionService, WorkspaceService, type AuditEvent, type CheckedImage, type Principal, type SessionImageStore, type TenancyService } from '../src/index.ts';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoryCredentialStore } from './fakes.ts';
import { MemoryEvents, MemoryFs, MemoryInstances, MemoryInstructions, MemoryKernels, MemoryLauncher, MemorySessions } from './runtime-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const alice: Principal = { tenantId: T, memberId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]) };
const bob: Principal = { ...alice, memberId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' };
let sim: SimModelServer;
const pools: RuntimePool[] = [];
type Internals = { onKernelEvent(i: string, e: unknown): Promise<void>; mapKernelSession(i: string, k: string, t: { tenantId: string; sessionId: string }): Promise<void> };

beforeAll(async () => {
  sim = await startSimModel();
});
afterAll(async () => sim.close());
afterEach(async () => {
  for (const p of pools.splice(0)) await p.shutdown();
});

function setup(sweep: { tenantId: string; id: string; reason: 'expired' | 'access-ended' }[] = [], options: { resumable?: boolean; backoffMs?: number[]; gatewayUrl?: string; auditFails?: (type: string) => boolean; cryptoGate?: (tenantId: string) => Promise<void>; logs?: Record<string, unknown>[]; images?: SessionImageStore; imageModel?: boolean } = {}) {
  const launcher = new MemoryLauncher();
  const poolKernels = new MemoryKernels();
  poolKernels.adapter.resumable = options.resumable ?? true;
  const pool = new RuntimePool({ store: new MemoryInstances(), launcher, kernels: poolKernels }, { backoffMs: options.backoffMs ?? [10] });
  pools.push(pool);
  const credStore = new MemoryCredentialStore();
  const sessions = new MemorySessions();
  const events = new MemoryEvents();
  const audits: AuditEvent[] = [];
  const principals = new Map<string, Principal>([
    [alice.memberId, alice],
    [bob.memberId, bob],
  ]);
  const tenancy = {
    assertCanEnterSpace: async (p: Principal, s: string) => {
      if (!p.spaceRoles.has(s)) throw Object.assign(new Error('no'), { status: 403 });
    },
    principal: async (_t: string, m: string) => {
      const p = principals.get(m);
      if (p === undefined) throw Object.assign(new Error('disabled'), { status: 401 });
      return p;
    },
  } as unknown as TenancyService;
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: options.gatewayUrl ?? sim.url, apiKeyEnv: 'K', models: [{ id: 'sim-orchestrator', ...(options.imageModel ? { imageInput: true } : {}) }], defaultModel: 'sim-orchestrator' } });
  const svc = new SessionService({
    pool,
    kernels: new MemoryKernels(),
    tenancy,
    workspace: new WorkspaceService('/data/ws', new MemoryFs(), new MemoryInstructions()),
    credentials: new CredentialService(credStore, testSuite()),
    store: sessions,
    events: new EventLog(events),
    audit: {
      record: (e) => {
        if (options.auditFails?.(e.type)) throw new Error('audit down');
        audits.push(e);
      },
    },
    sweepSource: { toClose: async () => sweep },
    config: { profileFor: async () => profile, kernelVersionFor: async () => '1.0.0', credentialHeader: 'x-guling-session', maxQueuedPrompts: 2 },
    ...(options.cryptoGate ? { cryptoGate: options.cryptoGate } : {}),
    ...(options.logs ? { log: (e: Record<string, unknown>) => void options.logs!.push(e) } : {}),
    ...(options.images ? { images: options.images } : {}),
  });
  return { svc, launcher, credStore, sessions, events, audits, pool, principals };
}

describe('NFR-SEC-003 会话入口与本轮中断（规格 020 AC7、M6）', () => {
  it('no usable column DEK: creating a session and sending a message are refused (503) before the kernel sees anything', async () => {
    let refuse = false;
    const gate = async () => {
      if (refuse) throw cryptoUnavailable(new Error('transit down'));
    };
    const { svc, events, launcher } = setup([], { cryptoGate: gate });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    refuse = true;
    const launched = launcher.channels.size;
    await expect(svc.create(alice, { spaceId: SPACE, purpose: 'clinical' })).rejects.toMatchObject({ status: 503, publicCode: 'crypto-unavailable' });
    expect(launcher.channels.size).toBe(launched);
    const before = events.rows.length;
    await expect(svc.prompt(alice, s.id, '[[say:不应出现]]')).rejects.toMatchObject({ status: 503, publicCode: 'crypto-unavailable' });
    expect(events.rows.length).toBe(before);
  });

  it('an event of the turn that cannot be stored: turn cancelled, session interrupted (crypto-unavailable), error pushed, alerted — never dropped silently', async () => {
    const logs: Record<string, unknown>[] = [];
    const { svc, events, sessions, audits } = setup([], { logs });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const pushed: { type: string; payload: Record<string, unknown> }[] = [];
    (svc as unknown as { events: EventLog }).events.subscribe(s.id, (e) => void pushed.push(e));
    const append = events.append.bind(events);
    events.append = async (t, sid, type, payload) => {
      if (type === 'message.delta') throw cryptoUnavailable(new Error('transit down'));
      return append(t, sid, type, payload);
    };
    await svc.prompt(alice, s.id, '[[say:合成回答]]');
    await expect.poll(() => sessions.rows.get(s.id)?.status).toBe('interrupted');
    expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'session.event-lost', sessionId: s.id, type: 'message.delta', reason: 'crypto-unavailable' }));
    expect(pushed.some((e) => e.type === 'session.interrupted' && e.payload.code === 'crypto-unavailable')).toBe(true);
    expect(audits.find((a) => a.type === 'session.interrupted')?.after).toMatchObject({ reason: 'crypto-unavailable' });
    expect(JSON.stringify(logs)).not.toContain('合成回答');
  });
});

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

  it('keeps kernel events that arrive before the session mapping exists and records them once mapped', async () => {
    const { svc, events } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const internals = svc as unknown as Internals;
    await internals.onKernelEvent('inst-a', { type: 'kernel.unknown', sessionId: 'k-early', kind: 'config_option_update', raw: {} });
    expect(events.rows.some((e) => e.type === 'kernel.unknown')).toBe(false);
    await internals.mapKernelSession('inst-a', 'k-early', { tenantId: T, sessionId: s.id });
    expect(events.rows.filter((e) => e.sessionId === s.id && e.type === 'kernel.unknown')).toHaveLength(1);
  });

  it('ignores events an instance sends for a session hosted on another instance', async () => {
    const { svc, events } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const internals = svc as unknown as Internals;
    await internals.mapKernelSession('inst-a', 'k-victim', { tenantId: T, sessionId: s.id });
    await internals.onKernelEvent('inst-b', { type: 'message.delta', sessionId: 'k-victim', text: '伪造' });
    expect(events.rows.some((e) => e.sessionId === s.id && e.payload.text === '伪造')).toBe(false);
  });

  it('releases the slot once when two closes race', async () => {
    const { svc, sessions } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const pool = (svc as unknown as { pool: RuntimePool }).pool;
    let releases = 0;
    const original = pool.release.bind(pool);
    pool.release = async (t, i) => {
      releases++;
      return original(t, i);
    };
    await Promise.all([svc.close(alice, s.id), svc.close(alice, s.id)]);
    expect(releases).toBe(1);
    expect(sessions.rows.get(s.id)!.status).toBe('closed');
  });

  it('ends access to history once the member can no longer enter the space', async () => {
    const { svc } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const left: Principal = { ...alice, spaceRoles: new Map() };
    await expect(svc.get(left, s.id)).rejects.toMatchObject({ status: 403 });
    expect(await svc.list(left)).toEqual([]);
    await expect(svc.close(left, s.id)).resolves.toBeUndefined();
  });

  it('AC4b: the sweeper closes sessions the database reports and frees their slots', async () => {
    const toClose: { tenantId: string; id: string; reason: 'expired' | 'access-ended' }[] = [];
    const { svc, sessions, credStore, events } = setup(toClose);
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    toClose.push({ tenantId: T, id: s.id, reason: 'expired' });
    expect(await svc.sweep()).toBe(1);
    expect(sessions.rows.get(s.id)!.status).toBe('closed');
    expect([...credStore.rows.values()].every((c) => c.revoked)).toBe(true);
    expect(events.rows.find((e) => e.sessionId === s.id && e.type === 'session.closed')?.payload.reason).toContain('到期');
    expect(await svc.sweep()).toBe(0);
  });

  it('fails creation when the session left starting before activation (instance died meanwhile)', async () => {
    const { svc, sessions, credStore } = setup();
    const original = sessions.activate.bind(sessions);
    sessions.activate = async (t, id, k) => {
      sessions.rows.get(id)!.status = 'interrupted';
      return original(t, id, k);
    };
    await expect(svc.create(alice, { spaceId: SPACE, purpose: 'clinical' })).rejects.toMatchObject({ status: 503 });
    expect([...credStore.rows.values()].every((c) => c.revoked)).toBe(true);
    expect([...sessions.rows.values()].some((s) => s.status === 'active')).toBe(false);
  });

  it('spec 005: session lifecycle is audited; a kernel permission rejection is audited without its title', async () => {
    const { svc, audits, launcher } = setup([], { resumable: false });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await svc.close(alice, s.id);
    expect(audits.map((a) => [a.type, a.actor])).toEqual([
      ['session.created', alice.memberId],
      ['session.closed', alice.memberId],
    ]);
    const s2 = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const internals = svc as unknown as Internals;
    await internals.mapKernelSession(s2.instanceId, 'k-perm', { tenantId: T, sessionId: s2.id });
    await internals.onKernelEvent(s2.instanceId, { type: 'permission.requested', sessionId: 'k-perm', title: '写入 患者张三 的病历', decision: 'rejected' });
    const rejected = audits.find((a) => a.type === 'kernel.permission-rejected')!;
    expect(rejected).toMatchObject({ actor: 'system', target: s2.id, after: { decision: 'rejected' } });
    expect(JSON.stringify(rejected)).not.toContain('张三');
    // The model controls the rate: further rejections within a minute are counted, not written.
    await internals.onKernelEvent(s2.instanceId, { type: 'permission.requested', sessionId: 'k-perm', title: 'x', decision: 'rejected' });
    expect(audits.filter((a) => a.type === 'kernel.permission-rejected')).toHaveLength(1);
    launcher.channels.get(s2.instanceId)!.crash();
    await expect.poll(() => audits.some((a) => a.type === 'session.interrupted' && a.target === s2.id)).toBe(true);
  });

  it('replaces a first message that looks like personal data with a neutral title', async () => {
    const { svc, sessions } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await svc.prompt(alice, s.id, '[[say:好]] 患者电话 13812345678');
    expect(sessions.rows.get(s.id)!.title).toBe('新会话');
  });

  it('does not expose the kernel version to members in session.started', async () => {
    const { svc, events } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    expect(events.rows.find((e) => e.sessionId === s.id && e.type === 'session.started')?.payload).toEqual({ purpose: 'clinical' });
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

  it('an instance crash without in-place recovery interrupts the session, revokes its credential and tells the user', async () => {
    const { svc, launcher, credStore, events, sessions } = setup([], { resumable: false });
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

const live = (credStore: MemoryCredentialStore, sessionId: string) => [...credStore.rows.values()].filter((r) => r.sessionId === sessionId && !r.revoked);
const types = (events: MemoryEvents, sessionId: string) => events.rows.filter((e) => e.sessionId === sessionId).map((e) => e.type);

describe('REQ-SES-002 原地恢复会话（规格 009）', () => {

  it('AC2: resumes with a rotated credential, audits it, and the conversation continues with its history', async () => {
    const { svc, launcher, credStore, events, sessions, audits } = setup();
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await svc.prompt(alice, s.id, '[[say:恢复前]] HISTORY-MARKER');
    await expect.poll(() => types(events, s.id)).toContain('turn.end');
    const keyOf = (sessionId: string) => [...credStore.rows.entries()].filter(([, r]) => r.sessionId === sessionId && !r.revoked).map(([hash]) => hash);
    const [before] = keyOf(s.id);
    launcher.channels.get(s.instanceId)!.crash();
    await expect.poll(() => types(events, s.id)).toContain('session.recovered');
    expect(types(events, s.id).filter((t) => t.startsWith('session.recover'))).toEqual(['session.recovering', 'session.recovered']);
    expect(sessions.rows.get(s.id)!.status).toBe('active');
    const after = keyOf(s.id);
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before);
    expect(audits.filter((a) => a.type === 'session.recovered')).toEqual([expect.objectContaining({ actor: 'system', target: s.id, after: { instanceId: s.instanceId } })]);
    const marker = sim.requests.length;
    await svc.prompt(alice, s.id, '[[say:恢复后]]');
    await expect.poll(() => types(events, s.id).filter((t) => t === 'turn.end').length).toBe(2);
    expect(JSON.stringify(sim.requests.slice(marker).map((r) => r.body.messages))).toContain('HISTORY-MARKER');
  });

  it('AC2: one session that cannot be resumed is interrupted alone, its slot released; the others recover', async () => {
    const { svc, launcher, sessions, principals, pool } = setup();
    const a = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const b = await svc.create(bob, { spaceId: SPACE, purpose: 'clinical' });
    expect(b.instanceId).toBe(a.instanceId);
    principals.delete(bob.memberId); // bob was disabled while the instance was down
    launcher.channels.get(a.instanceId)!.crash();
    await expect.poll(() => sessions.rows.get(b.id)!.status).toBe('interrupted');
    await expect.poll(() => svc.isRecovering(a.id)).toBe(false);
    expect(sessions.rows.get(a.id)!.status).toBe('active');
    expect((await pool.list(T)).find((i) => i.id === a.instanceId)!.activeSessions).toBe(1);
  });

  it('AC2: an audit failure on recovery interrupts the session (granting access is not an ADR-0016 exception)', async () => {
    const { svc, launcher, sessions, credStore } = setup([], { auditFails: (t) => t === 'session.recovered' });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    launcher.channels.get(s.instanceId)!.crash();
    await expect.poll(() => sessions.rows.get(s.id)!.status).toBe('interrupted');
    expect(live(credStore, s.id)).toHaveLength(0);
  });

  it('a session closed while its instance restarts is not resumed and keeps no credential', async () => {
    const { svc, launcher, sessions, credStore, events, pool } = setup([], { backoffMs: [150] });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    launcher.channels.get(s.instanceId)!.crash();
    await expect.poll(() => svc.isRecovering(s.id)).toBe(true);
    await svc.close(alice, s.id);
    await expect.poll(() => pool.driverOf(s.instanceId) !== undefined, { timeout: 2000 }).toBe(true);
    await expect.poll(() => svc.isRecovering(s.id)).toBe(false);
    expect(sessions.rows.get(s.id)!.status).toBe('closed');
    expect(live(credStore, s.id)).toHaveLength(0);
    expect(types(events, s.id)).not.toContain('session.recovered');
  });

  it('a failed turn shows a recognised gateway refusal, never the request text', async () => {
    const replies = [
      { status: 403, body: { error: { type: 'permission_error', code: 'egress_denied', message: '出域网关拒绝：内容含疑似真实标识（身份证号）', rules: ['cn-id'] } } },
      { status: 502, body: { error: { type: 'server_error', code: 'backend_rate_limited', message: '模型提供商限流，请稍后再试' } } },
      { status: 500, body: { error: { type: 'server_error', code: 'x', message: '患者 110101199003071233 内部错误' } } },
    ];
    let n = 0;
    const gw = createServer((_req, res) => {
      const r = replies[n++ % replies.length]!;
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(JSON.stringify(r.body));
    });
    await new Promise<void>((r) => gw.listen(0, '127.0.0.1', r));
    const { svc, events } = setup([], { gatewayUrl: `http://127.0.0.1:${(gw.address() as AddressInfo).port}/v1` });
    try {
      const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
      const failed = () => events.rows.filter((e) => e.sessionId === s.id && e.type === 'turn.failed').map((e) => (e.payload as { message: string }).message);
      for (const [i, text] of ['一', '二', '三'].entries()) {
        await svc.prompt(alice, s.id, text);
        await expect.poll(failed).toHaveLength(i + 1);
      }
      expect(failed()).toEqual(['出域网关拒绝：内容含疑似真实标识（身份证号）', '模型提供商限流，请稍后再试', '本轮处理失败']);
    } finally {
      gw.closeAllConnections();
      await new Promise((r) => gw.close(r));
    }
  });

  it('AC3: messages and cancel during recovery are refused with 503; in-flight and queued turns fail', async () => {
    // A model gateway that never answers keeps the first turn in flight.
    const hang = createServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    const { svc, launcher, events } = setup([], { backoffMs: [300], gatewayUrl: `http://127.0.0.1:${(hang.address() as AddressInfo).port}/v1` });
    try {
      const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
      await svc.prompt(alice, s.id, '第一条');
      await svc.prompt(alice, s.id, '第二条（排队）');
      launcher.channels.get(s.instanceId)!.crash();
      await expect.poll(() => svc.isRecovering(s.id)).toBe(true);
      await expect(svc.prompt(alice, s.id, '恢复中')).rejects.toMatchObject({ status: 503 });
      await expect(svc.cancel(alice, s.id)).rejects.toMatchObject({ status: 503 });
      await expect.poll(() => types(events, s.id).filter((t) => t === 'turn.failed').length).toBe(2);
      await expect.poll(() => types(events, s.id)).toContain('session.recovered');
      expect(types(events, s.id).filter((t) => t === 'turn.failed')).toHaveLength(2); // the queued one did not run on the new process
    } finally {
      hang.closeAllConnections();
      await new Promise((r) => hang.close(r));
    }
  });
});

describe('规格 009 安全审查 M3：恢复整体失败', () => {
  it('when the session listing fails after the restart, the sessions are abandoned: credential revoked, not stuck recovering', async () => {
    const { svc, launcher, sessions, credStore, pool } = setup([], { backoffMs: [100] });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    launcher.channels.get(s.instanceId)!.crash();
    await expect.poll(() => svc.isRecovering(s.id)).toBe(true);
    const real = sessions.activeOnInstance.bind(sessions);
    sessions.activeOnInstance = async () => {
      throw new Error('database unavailable');
    };
    await expect.poll(() => pool.driverOf(s.instanceId) !== undefined, { timeout: 2000 }).toBe(true);
    await expect.poll(() => svc.isRecovering(s.id)).toBe(false);
    sessions.activeOnInstance = real;
    expect(live(credStore, s.id)).toHaveLength(0);
    expect(sessions.rows.get(s.id)!.status).toBe('interrupted');
  });
});

// A 1×1 PNG (synthetic).
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
class MemoryImages implements SessionImageStore {
  readonly rows: { tenantId: string; sessionId: string; image: CheckedImage }[] = [];
  async put(tenantId: string, sessionId: string, images: readonly CheckedImage[]) {
    for (const image of images) this.rows.push({ tenantId, sessionId, image });
  }
  async get(tenantId: string, sessionId: string, id: string) {
    const r = this.rows.find((x) => x.tenantId === tenantId && x.sessionId === sessionId && x.image.id === id);
    return r === undefined ? undefined : { mimeType: r.image.mimeType, bytes: r.image.bytes };
  }
}

describe('REQ-SES-007 消息图片（规格 052）', () => {
  it('stores the images, records only their references and sends them to the kernel as image parts', async () => {
    const images = new MemoryImages();
    const { svc, events } = setup([], { images, imageModel: true });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await svc.prompt(alice, s.id, '[[say:@images]]', [{ mimeType: 'image/png', data: PNG }]);
    await expect.poll(() => events.rows.find((e) => e.sessionId === s.id && e.type === 'message.delta')?.payload.text).toBe('IMAGES:1:image/png');
    const user = events.rows.find((e) => e.sessionId === s.id && e.type === 'user.message')!;
    expect(user.payload).toEqual({ text: '[[say:@images]]', images: [{ id: images.rows[0]!.image.id, mimeType: 'image/png', bytes: Buffer.from(PNG, 'base64').length, sha256: images.rows[0]!.image.sha256 }] });
    expect(JSON.stringify(events.rows)).not.toContain(PNG.slice(0, 20));
    expect((await svc.image(alice, s.id, images.rows[0]!.image.id)).bytes.toString('base64')).toBe(PNG);
    // Another member cannot read it (the session is not theirs).
    await expect(svc.image(bob, s.id, images.rows[0]!.image.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.image(alice, s.id, '99999999-9999-4999-8999-999999999999')).rejects.toMatchObject({ status: 404 });
  });

  it('refuses images the model cannot take, bad images and empty messages — before anything is stored', async () => {
    const images = new MemoryImages();
    const { svc, events } = setup([], { images });
    const s = await svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    const before = events.rows.length;
    await expect(svc.prompt(alice, s.id, '看图', [{ mimeType: 'image/png', data: PNG }])).rejects.toMatchObject({ status: 400, publicCode: 'images-unsupported' });
    const ok = setup([], { images, imageModel: true });
    const s2 = await ok.svc.create(alice, { spaceId: SPACE, purpose: 'clinical' });
    await expect(ok.svc.prompt(alice, s2.id, '看图', [{ mimeType: 'image/jpeg', data: PNG }])).rejects.toMatchObject({ status: 400, publicCode: 'image-invalid' });
    await expect(ok.svc.prompt(alice, s2.id, '看图', Array.from({ length: 6 }, () => ({ mimeType: 'image/png', data: PNG })))).rejects.toMatchObject({ publicCode: 'image-invalid' });
    await expect(ok.svc.prompt(alice, s2.id, '看图', [{ mimeType: 'image/png', data: `${PNG}\n` }])).rejects.toMatchObject({ publicCode: 'image-invalid' });
    await expect(ok.svc.prompt(alice, s2.id, '  ')).rejects.toMatchObject({ status: 400 });
    expect(images.rows).toHaveLength(0);
    expect(events.rows.length).toBe(before);
  });
});
