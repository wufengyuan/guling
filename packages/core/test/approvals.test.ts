import { testSuite } from '@guling/crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { ApprovalService, CredentialService, DomainError, sensitiveHintOf, EventLog, RuntimePool, SessionService, WorkspaceService, type AuditSink, type CredentialContext, type Principal, type TenancyService, type Transactor, type WriteExecutor } from '../src/index.ts';
import { MemoryCredentialStore } from './fakes.ts';
import { MemoryApprovals, MemoryToolWrites, MemoryEvents, MemoryFs, MemoryInstances, MemoryInstructions, MemoryKernels, MemoryLauncher, MemorySessions } from './runtime-fakes.ts';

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

function setup(options: { auditFails?: (type: string) => boolean; resumable?: boolean; backoffMs?: number[]; executor?: WriteExecutor } = {}) {
  const launcher = new MemoryLauncher();
  const poolKernels = new MemoryKernels();
  poolKernels.adapter.resumable = options.resumable ?? true;
  const pool = new RuntimePool({ store: new MemoryInstances(), launcher, kernels: poolKernels }, { backoffMs: options.backoffMs ?? [10] });
  pools.push(pool);
  const principals = new Map<string, Principal>([
    [alice.memberId, alice],
    [bob.memberId, bob],
  ]);
  const tenancy = {
    assertCanEnterSpace: async (p: Principal, s: string) => {
      if (!p.spaceRoles.has(s)) throw Object.assign(new Error('no'), { status: 403 });
    },
    principal: async (_t: string, m: string) => principals.get(m)!,
  } as unknown as TenancyService;
  const audits: { type: string; target: string }[] = [];
  const payloads: { type: string; after: unknown }[] = [];
  const audit: AuditSink = {
    record: (e) => {
      if (options.auditFails?.(e.type)) throw new DomainError('unavailable', '审计暂不可用');
      audits.push({ type: e.type, target: e.target });
      payloads.push({ type: e.type, after: e.after });
    },
  };
  const credStore = new MemoryCredentialStore();
  const events = new MemoryEvents();
  const sessionStore = new MemorySessions();
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'K', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const sessions = new SessionService({
    pool,
    kernels: new MemoryKernels(),
    tenancy,
    workspace: new WorkspaceService('/data/ws', new MemoryFs(), new MemoryInstructions()),
    credentials: new CredentialService(credStore, testSuite()),
    store: sessionStore,
    events: new EventLog(events),
    audit,
    config: { profileFor: async () => profile, kernelVersionFor: async () => '1.0.0', credentialHeader: 'x-guling-session', maxQueuedPrompts: 4 },
  });
  const store = new MemoryApprovals();
  // Stands in for the database transaction: a thrown error restores the approvals as they were.
  const tx: Transactor = {
    inTenant: async (_t, fn) => {
      const snapshot = new Map([...store.rows].map(([k, v]) => [k, { ...v }]));
      try {
        return await fn();
      } catch (error) {
        store.rows = snapshot;
        throw error;
      }
    },
  };
  const due: { tenantId: string; id: string }[] = [];
  const writes = new MemoryToolWrites(store);
  const executed: string[] = [];
  const executor: WriteExecutor = options.executor ?? { execute: async (_t, id) => (executed.push(id), { status: 'executed', text: '{"orderId":"O-1"}' }) };
  const approvals = new ApprovalService({ store, sessions, tenancy, audit, tx, sweepSource: { toExpire: async () => due.splice(0) }, writes, writeSweepSource: writes, executor });
  const contextOf = async (p: Principal): Promise<CredentialContext> => {
    const s = await sessions.create(p, { spaceId: SPACE, purpose: 'clinical' });
    return { tenantId: T, memberId: p.memberId, spaceId: SPACE, sessionId: s.id, instanceId: s.instanceId, parentSessionId: null };
  };
  return { approvals, sessions, store, events, audits, payloads, due, principals, sessionStore, contextOf, launcher, pool, writes, executed };
}

describe('REQ-APR-001 敏感提示（规格 006 AC9）', () => {
  it('flags questions that contain or ask for personal data, on normalised text', () => {
    expect(sensitiveHintOf('请提供患者的身份证号')).toBe(true);
    expect(sensitiveHintOf('请告诉我您的验证码')).toBe(true);
    expect(sensitiveHintOf('病人电话 138 1234 5678 对吗')).toBe(true);
    expect(sensitiveHintOf('请确认就诊科室')).toBe(false);
    expect(sensitiveHintOf('请选择', ['13812345678', '其他'])).toBe(true); // options count too
  });
});

describe('REQ-APR-001 待办', () => {
  it('ask_user creates a pending to-do at once and records approval.requested in the session', async () => {
    const { approvals, events, audits, contextOf } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: '请确认就诊科室', options: ['心内科', '神经内科'] });
    expect(a).toMatchObject({ status: 'pending', kind: 'question', title: '请确认就诊科室', options: ['心内科', '神经内科'], memberId: alice.memberId });
    expect(a.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 60_000);
    expect(events.rows.find((e) => e.sessionId === ctx.sessionId && e.type === 'approval.requested')?.payload.approvalId).toBe(a.id);
    expect(audits).toContainEqual({ type: 'approval.requested', target: a.id });
    expect((await approvals.list(alice)).map((x) => x.id)).toEqual([a.id]);
  });

  it('AC2b: at most 20 pending to-dos per session', async () => {
    const { approvals, contextOf } = setup();
    const ctx = await contextOf(alice);
    for (let i = 0; i < 20; i++) await approvals.ask(ctx, { question: `问题 ${i}` });
    await expect(approvals.ask(ctx, { question: '再问一个' })).rejects.toMatchObject({ status: 429 });
  });

  it('AC2b: concurrent asks cannot overshoot the limit; a closed session takes no new to-dos', async () => {
    const { approvals, store, contextOf } = setup();
    const ctx = await contextOf(alice);
    const results = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => approvals.ask(ctx, { question: `并发 ${i}` })));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(20);
    store.ended.add(ctx.sessionId);
    store.rows.clear();
    await expect(approvals.ask(ctx, { question: '会话已结束' })).rejects.toMatchObject({ status: 401 });
  });

  it('AC4: a to-do past its deadline cannot be answered before the sweeper runs', async () => {
    const { approvals, store, contextOf } = setup();
    const a = await approvals.ask(await contextOf(alice), { question: 'x' });
    store.rows.get(a.id)!.expiresAt = new Date(Date.now() - 1000);
    await expect(approvals.decide(alice, a.id, { action: 'answer', text: '晚了' })).rejects.toMatchObject({ status: 409, message: '待办已超时' });
  });

  it('AC6: refuses executor credentials, members who left the space, and invalid input', async () => {
    const { approvals, principals, contextOf } = setup();
    const ctx = await contextOf(alice);
    await expect(approvals.ask({ ...ctx, parentSessionId: ctx.sessionId }, { question: 'x' })).rejects.toMatchObject({ status: 403 });
    await expect(approvals.ask(ctx, { question: '  ' })).rejects.toMatchObject({ status: 400 });
    await expect(approvals.ask(ctx, { question: 'x', options: Array.from({ length: 9 }, (_, i) => `o${i}`) })).rejects.toMatchObject({ status: 400 });
    principals.set(alice.memberId, { ...alice, spaceRoles: new Map() });
    await expect(approvals.ask(ctx, { question: '离开空间后还能问吗' })).rejects.toMatchObject({ status: 403 });
  });

  it("AC2: another member's to-do is not found; the title hides personal data", async () => {
    const { approvals, contextOf } = setup();
    const a = await approvals.ask(await contextOf(alice), { question: '患者电话 13812345678 是否正确' });
    expect(a.title).toBe('待回答的问题');
    await expect(approvals.decide(bob, a.id, { action: 'reject' })).rejects.toMatchObject({ status: 404 });
    expect(await approvals.list(bob)).toEqual([]);
  });

  it('spec 005 AC4: a failed insert writes no audit; a failed audit leaves no to-do (same transaction)', async () => {
    const { approvals, store, audits, contextOf } = setup();
    const ctx = await contextOf(alice);
    store.failInsert = true;
    await expect(approvals.ask(ctx, { question: 'x' })).rejects.toThrow('db down');
    expect(audits.some((x) => x.type.startsWith('approval.'))).toBe(false);

    const failing = setup({ auditFails: (t) => t === 'approval.requested' });
    await expect(failing.approvals.ask(await failing.contextOf(alice), { question: 'x' })).rejects.toMatchObject({ status: 503 });
    expect(failing.store.rows.size).toBe(0);
  });
});

describe('REQ-APR-002 处理后投递回会话', () => {
  it('an answer is delivered to the session as a message and the agent replies', async () => {
    const { approvals, events, contextOf } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: '请确认科室' });
    const done = await approvals.decide(alice, a.id, { action: 'answer', text: '心内科' });
    expect(done).toMatchObject({ status: 'answered', answer: '心内科', decidedBy: alice.memberId });
    const mine = () => events.rows.filter((e) => e.sessionId === ctx.sessionId);
    const delivered = mine().find((e) => e.type === 'user.message' && e.payload.origin === 'approval');
    expect(delivered?.payload.text).toBe(`[古灵待办 ${a.id.replace(/-/g, '').slice(0, 8)}] 已回答：心内科`);
    expect(mine().find((e) => e.type === 'approval.resolved')?.payload).toMatchObject({ approvalId: a.id, status: 'answered', delivered: true });
    await expect.poll(() => mine().some((e) => e.type === 'message.delta' && String(e.payload.text).includes('已回答：心内科'))).toBe(true);
  });

  it('a second or concurrent decision is a conflict (409)', async () => {
    const { approvals, contextOf } = setup();
    const a = await approvals.ask(await contextOf(alice), { question: 'x' });
    const results = await Promise.allSettled([approvals.decide(alice, a.id, { action: 'reject' }), approvals.decide(alice, a.id, { action: 'answer', text: '好' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  });

  it('AC7: when the decision audit fails the decision is undone (503) and nothing is delivered', async () => {
    const { approvals, store, events, contextOf } = setup({ auditFails: (t) => t === 'approval.decided' });
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: 'x' });
    await expect(approvals.decide(alice, a.id, { action: 'answer', text: '好' })).rejects.toMatchObject({ status: 503 });
    expect(store.rows.get(a.id)).toMatchObject({ status: 'pending', answer: null, decidedBy: null, decidedAt: null }); // rolled back
    expect(events.rows.some((e) => e.sessionId === ctx.sessionId && e.payload.origin === 'approval')).toBe(false);
  });

  it('an answer needs text; leaving the space blocks deciding (403)', async () => {
    const { approvals, contextOf } = setup();
    const a = await approvals.ask(await contextOf(alice), { question: 'x' });
    await expect(approvals.decide(alice, a.id, { action: 'answer' })).rejects.toMatchObject({ status: 400 });
    await expect(approvals.decide({ ...alice, spaceRoles: new Map() }, a.id, { action: 'reject' })).rejects.toMatchObject({ status: 403 });
  });

  it('AC3: when delivery is not possible the decision stands and approval.resolved says delivered: false', async () => {
    const { approvals, sessions, events, contextOf } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: 'x' });
    sessions.deliver = async () => false; // session ended or queue full
    const done = await approvals.decide(alice, a.id, { action: 'answer', text: '好' });
    expect(done.status).toBe('answered');
    expect(events.rows.find((e) => e.type === 'approval.resolved' && e.payload.approvalId === a.id)?.payload).toMatchObject({ status: 'answered', delivered: false });
    expect(events.rows.some((e) => e.sessionId === ctx.sessionId && e.payload.origin === 'approval')).toBe(false);
  });

  it('closing the session cancels its to-dos, so a later decision is a conflict (409) and nothing is emitted', async () => {
    const { approvals, sessions, events, contextOf } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: 'x' });
    const b = await approvals.ask(ctx, { question: 'y' });
    await sessions.close(alice, ctx.sessionId);
    // Closing cancelled both: deciding is now a conflict.
    await expect(approvals.decide(alice, a.id, { action: 'reject' })).rejects.toMatchObject({ status: 409 });
    expect(events.rows.filter((e) => e.type === 'approval.resolved' && [a.id, b.id].includes(String(e.payload.approvalId)))).toEqual([]);
  });
});

describe('REQ-APR-003 超时与取消', () => {
  it('the sweeper expires overdue to-dos and delivers a timeout-as-rejection', async () => {
    const { approvals, events, audits, due, contextOf } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: 'x' });
    due.push({ tenantId: T, id: a.id });
    expect(await approvals.sweep()).toBe(1);
    expect(events.rows.find((e) => e.sessionId === ctx.sessionId && e.payload.origin === 'approval')?.payload.text).toContain('已超时（按拒绝处理）');
    expect(audits).toContainEqual({ type: 'approval.expired', target: a.id });
    expect(await approvals.sweep()).toBe(0);
  });

  it('closing the session cancels its pending to-dos with an audit record and no session event', async () => {
    const { approvals, sessions, store, events, audits, contextOf } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: 'x' });
    await sessions.close(alice, ctx.sessionId);
    expect(store.rows.get(a.id)!.status).toBe('cancelled');
    expect(audits).toContainEqual({ type: 'approval.cancelled', target: a.id });
    const mine = events.rows.filter((e) => e.sessionId === ctx.sessionId).map((e) => e.type);
    expect(mine.at(-1)).toBe('session.closed');
  });
});

describe('REQ-APR-003 中断', () => {
  it('an instance crash without in-place recovery interrupts the session and cancels its pending to-dos', async () => {
    const { approvals, store, audits, contextOf, launcher } = setup({ resumable: false });
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: 'x' });
    launcher.channels.get(ctx.instanceId)!.crash();
    await expect.poll(() => store.rows.get(a.id)!.status).toBe('cancelled');
    expect(audits).toContainEqual({ type: 'approval.cancelled', target: a.id });
  });

  it('expiry and cancellation audit failures raise alerts without blocking', async () => {
    const logs: Record<string, unknown>[] = [];
    const { approvals, sessions, store, due, contextOf } = setup({ auditFails: (t) => t === 'approval.expired' || t === 'approval.cancelled' });
    (approvals as unknown as { log: (e: Record<string, unknown>) => void }).log = (e) => void logs.push(e);
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: 'x' });
    const b = await approvals.ask(ctx, { question: 'y' });
    due.push({ tenantId: T, id: a.id });
    expect(await approvals.sweep()).toBe(1);
    await sessions.close(alice, ctx.sessionId);
    expect(store.rows.get(b.id)!.status).toBe('cancelled');
    expect(logs.filter((e) => e.event === 'audit.write-failed' && e.level === 'alert').map((e) => e.auditType)).toEqual(['approval.expired', 'approval.cancelled']);
  });
});

describe('REQ-SES-007 内部投递', () => {
  it('deliver queues only into active sessions', async () => {
    const { sessions, contextOf } = setup();
    const ctx = await contextOf(alice);
    expect(await sessions.deliver(T, ctx.sessionId, 'hello', 'approval')).toBe(true);
    await sessions.close(alice, ctx.sessionId);
    expect(await sessions.deliver(T, ctx.sessionId, 'hello', 'approval')).toBe(false);
    expect(await sessions.deliver(T, '99999999-9999-4999-8999-999999999999', 'x', 'approval')).toBe(false);
  });
});

describe('REQ-APR-002 实例原地恢复期间的待办（规格 009 AC3）', () => {
  it('a to-do survives an in-place restart; answering it while the session resumes returns at once and delivers afterwards', async () => {
    const { approvals, store, events, contextOf, launcher, pool, sessions } = setup({ backoffMs: [150] });
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: '选哪个方案？' });
    launcher.channels.get(ctx.instanceId)!.crash();
    await expect.poll(() => sessions.isRecovering(ctx.sessionId)).toBe(true);
    const started = Date.now();
    await approvals.decide(alice, a.id, { action: 'answer', text: '方案甲' });
    expect(Date.now() - started).toBeLessThan(100); // never blocked by the recovery
    expect(store.rows.get(a.id)!.status).toBe('answered');
    expect(events.rows.some((e) => e.type === 'approval.resolved')).toBe(false);
    // The instance becomes ready first; the answer waits for the session itself (spec 009 C1).
    await expect.poll(() => pool.driverOf(ctx.instanceId) !== undefined, { timeout: 2000 }).toBe(true);
    await expect.poll(() => events.rows.find((e) => e.type === 'approval.resolved')?.payload, { timeout: 3000 }).toMatchObject({ approvalId: a.id, delivered: true });
    expect(events.rows.filter((e) => e.sessionId === ctx.sessionId).map((e) => e.type)).toEqual(expect.arrayContaining(['session.recovering', 'session.recovered', 'user.message']));
  });

  it('when the session cannot be resumed the answer is recorded as not delivered', async () => {
    const { approvals, events, contextOf, launcher, principals, sessions } = setup({ backoffMs: [150] });
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: '选哪个方案？' });
    launcher.channels.get(ctx.instanceId)!.crash();
    await expect.poll(() => sessions.isRecovering(ctx.sessionId)).toBe(true);
    await approvals.decide(alice, a.id, { action: 'answer', text: '方案甲' });
    principals.delete(alice.memberId); // member gone meanwhile: the resume is refused
    await expect.poll(() => events.rows.find((e) => e.type === 'approval.resolved')?.payload, { timeout: 3000 }).toMatchObject({ approvalId: a.id, delivered: false });
  });
});

describe('规格 009 安全审查 L5：崩溃后尚未登记的窗口', () => {
  it('an answer in the window before the session is registered as recovering is still deferred and delivered', async () => {
    const { approvals, events, contextOf, launcher, pool } = setup({ backoffMs: [150] });
    const ctx = await contextOf(alice);
    const a = await approvals.ask(ctx, { question: '选哪个方案？' });
    launcher.channels.get(ctx.instanceId)!.crash();
    await expect.poll(() => pool.isRecovering(ctx.instanceId)).toBe(true);
    await approvals.decide(alice, a.id, { action: 'answer', text: '方案乙' });
    await expect.poll(() => events.rows.find((e) => e.type === 'approval.resolved')?.payload, { timeout: 3000 }).toMatchObject({ approvalId: a.id, delivered: true });
  });
});

const delivered = (events: MemoryEvents) => events.rows.filter((e) => e.type === 'user.message' && e.payload.origin === 'approval').map((e) => String(e.payload.text));


describe('REQ-APR-001/002 写操作审批（规格 010 AC4）', () => {
  const write = { connector: 'his', tool: 'order_draft', title: '医嘱草稿', args: { drug: '阿司匹林' } };
  it('a write to-do, its parameters and the audit commit together; the same id is idempotent', async () => {
    const { approvals, contextOf, writes, audits, store } = setup();
    const ctx = await contextOf(alice);
    const id = crypto.randomUUID();
    const a = await approvals.requestWrite(ctx, write, id);
    expect(a).toMatchObject({ id, kind: 'write', status: 'pending', question: expect.stringContaining('医嘱草稿') });
    expect(writes.rows.get(id)).toMatchObject({ status: 'awaiting', args: { drug: '阿司匹林' } });
    expect(audits).toContainEqual({ type: 'approval.requested', target: id });
    expect((await approvals.requestWrite(ctx, write, id)).id).toBe(id);
    expect([...store.rows.keys()].filter((k) => k === id)).toHaveLength(1);
    // Parameters must fit the table's jsonb check even after jsonb adds its spaces: refused as invalid up front.
    await expect(approvals.requestWrite(ctx, { ...write, args: { note: 'x'.repeat(8200) } }, crypto.randomUUID())).rejects.toMatchObject({ status: 400 });
  });

  it('only approve / reject apply to writes; approving returns at once and the result is delivered', async () => {
    const { approvals, contextOf, writes, events, executed } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    await expect(approvals.decide(alice, a.id, { action: 'answer', text: 'x' })).rejects.toMatchObject({ status: 400 });
    const r = await approvals.decide(alice, a.id, { action: 'approve' });
    expect(r.status).toBe('approved');
    expect(writes.rows.get(a.id)!.status).toBe('approved');
    await expect.poll(() => delivered(events)).toContainEqual(expect.stringContaining('已同意，执行结果：{"orderId":"O-1"}'));
    expect(executed).toEqual([a.id]);
  });

  it('REQ-APR-002 核实声明：只与写操作 approve 同用否则 400、记入 approval.decided、不改变处理结果', async () => {
    const { approvals, contextOf, payloads, executed } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    const attestation = 'verified-in-source-system' as const;
    await expect(approvals.decide(alice, a.id, { action: 'reject', attestation })).rejects.toMatchObject({ status: 400 });
    await expect(approvals.decide(alice, a.id, { action: 'approve', attestation: 'something-else' as never })).rejects.toMatchObject({ status: 400 });
    const q = await approvals.ask(ctx, { question: '请确认就诊科室' });
    await expect(approvals.decide(alice, q.id, { action: 'answer', text: '心内科', attestation })).rejects.toMatchObject({ status: 400 });
    const r = await approvals.decide(alice, a.id, { action: 'approve', attestation });
    expect(r.status).toBe('approved');
    expect(payloads.find((p) => p.type === 'approval.decided')!.after).toMatchObject({ status: 'approved', attestation });
    await expect.poll(() => executed).toEqual([a.id]);
    // Without the statement the write is approved just the same (a statement, not a control).
    const b = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    expect((await approvals.decide(alice, b.id, { action: 'approve' })).status).toBe('approved');
    expect(payloads.filter((p) => p.type === 'approval.decided').at(-1)!.after).not.toHaveProperty('attestation');
  });

  it('rejecting voids the write and delivers 已拒绝; questions still cannot be approved', async () => {
    const { approvals, contextOf, writes, events, executed } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    await approvals.decide(alice, a.id, { action: 'reject' });
    expect(writes.rows.get(a.id)!.status).toBe('void');
    await expect.poll(() => delivered(events)).toContainEqual(expect.stringContaining('已拒绝'));
    expect(executed).toEqual([]);
    const q = await approvals.ask(ctx, { question: 'x' });
    await expect(approvals.decide(alice, q.id, { action: 'approve' })).rejects.toMatchObject({ status: 400 });
  });

  it('the data plane unreachable before claiming → failed and told so; after claiming → the true state or 结果未知', async () => {
    const down = setup({ executor: { execute: async () => Promise.reject(new Error('unreachable')) } });
    const ctx = await down.contextOf(alice);
    const a = await down.approvals.requestWrite(ctx, write, crypto.randomUUID());
    await down.approvals.decide(alice, a.id, { action: 'approve' });
    await expect.poll(() => delivered(down.events)).toContainEqual(expect.stringContaining('未能执行'));
    expect(down.writes.rows.get(a.id)!.status).toBe('failed');
    expect(down.audits).toContainEqual({ type: 'tool.write-failed', target: a.id });

    let claimed!: MemoryToolWrites;
    const midway = setup({
      executor: {
        execute: async (_t, id) => {
          await claimed.transition(T, id, ['approved'], 'executing');
          throw new Error('timeout');
        },
      },
    });
    claimed = midway.writes;
    const ctx2 = await midway.contextOf(alice);
    const b = await midway.approvals.requestWrite(ctx2, write, crypto.randomUUID());
    await midway.approvals.decide(alice, b.id, { action: 'approve' });
    await expect.poll(() => delivered(midway.events)).toContainEqual(expect.stringContaining('执行结果未知'));
  });

  it('the sweep handles stuck writes: approved never claimed → failed; executing too long → unknown', async () => {
    const { approvals, contextOf, writes, events, audits } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    const b = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    writes.rows.get(a.id)!.status = 'approved';
    writes.rows.get(b.id)!.status = 'executing';
    expect(await approvals.sweepWrites()).toBe(2);
    expect([writes.rows.get(a.id)!.status, writes.rows.get(b.id)!.status]).toEqual(['failed', 'unknown']);
    await expect.poll(() => delivered(events).length).toBe(2);
    expect(audits.filter((x) => x.type === 'tool.write-failed')).toHaveLength(2);
  });

  it('expiry, session end and withdrawal void a pending write', async () => {
    const { approvals, contextOf, writes, due, store } = setup();
    const ctx = await contextOf(alice);
    const a = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    store.rows.get(a.id)!.expiresAt = new Date(Date.now() - 1000);
    due.push({ tenantId: T, id: a.id });
    await approvals.sweep();
    expect(writes.rows.get(a.id)!.status).toBe('void');
    const b = await approvals.requestWrite(ctx, write, crypto.randomUUID());
    await approvals.withdraw(T, b.id);
    expect([store.rows.get(b.id)!.status, writes.rows.get(b.id)!.status]).toEqual(['cancelled', 'void']);
    await approvals.withdraw(T, crypto.randomUUID()); // unknown id: nothing to do
  });
});

