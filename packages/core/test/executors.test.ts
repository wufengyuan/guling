// Spec 024 batch A (REQ-KER-003, REQ-SES-006, REQ-AUD-001, NFR-SEC-004): the executor service — creation in the executor
// pool, limits, turns, task delivery, AGENTS.md, endings and delivery to the parent. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { KernelProfile, type HarnessEvent, type KernelDriver, type OpenSessionRequest } from '@guling/kernel-port';
import {
  containsL3Marker,
  CredentialService,
  EventLog,
  EXECUTOR_INSTRUCTIONS,
  ExecutorService,
  MAX_DELEGATIONS_PER_HUMAN_TURN,
  type AuditEvent,
  type ExecutorEnd,
  type ExecutorRecord,
  type ExecutorStatus,
  type ExecutorStore,
  type KernelRegistry,
  type RuntimePool,
  type SealOutcome,
  type SessionRecord,
} from '../src/index.ts';
import { MemoryCredentialStore } from './fakes.ts';
import { MemoryEvents, MemorySessions } from './runtime-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PARENT = '55555555-5555-4555-8555-555555555555';
const PARENT_INSTANCE = 'g1111-personal-1';
const POOL = 'g1111-exec-1';

class MemoryExecutors implements ExecutorStore {
  rows = new Map<string, ExecutorRecord & { end?: ExecutorEnd }>();
  wrapped = new Set<string>();
  sessions?: MemorySessions;
  /** Called inside `insert` (a concurrent call winning the same id, security review L3). */
  beforeInsert?: (r: Omit<ExecutorRecord, 'status' | 'deadlineAt' | 'l3Served'>) => void;
  counted = 0;
  async get(_t: string, id: string) {
    const r = this.rows.get(id);
    return r && { ...r };
  }
  async byChild(_t: string, child: string) {
    return [...this.rows.values()].find((r) => r.childSessionId === child);
  }
  async lockAndCount(_t: string, memberId: string, parent: string, turn: string | null) {
    this.counted++;
    const all = [...this.rows.values()];
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const live = (r: ExecutorRecord) => ['starting', 'running', 'sealing'].includes(r.status);
    return {
      runningParent: all.filter((r) => r.parentSessionId === parent && live(r)).length,
      runningMember: all.filter((r) => r.memberId === memberId && live(r)).length,
      totalParent: all.filter((r) => r.parentSessionId === parent).length,
      inTurn: turn === null ? 0 : all.filter((r) => r.parentSessionId === parent && r.humanTurnId === turn).length,
      nextNumber: all.filter((r) => r.parentSessionId === parent).length + 1,
    };
  }
  async insert(r: Omit<ExecutorRecord, 'status' | 'deadlineAt' | 'l3Served'>) {
    this.beforeInsert?.(r);
    if (this.rows.has(r.id)) return undefined;
    const deadlineAt = new Date(Date.now() + 600_000);
    this.rows.set(r.id, { ...r, status: 'starting', deadlineAt });
    return { deadlineAt };
  }
  async setStatus(_t: string, id: string, from: readonly ExecutorStatus[], to: ExecutorStatus, end?: ExecutorEnd) {
    const r = this.rows.get(id);
    if (r === undefined || !from.includes(r.status)) return false;
    r.status = to;
    if (end !== undefined) r.end = end;
    return true;
  }
  async running(_t: string, by: { parentSessionId: string } | { model: string } | { spaceId: string }) {
    return [...this.rows.values()].filter((r) => ['starting', 'running', 'sealing'].includes(r.status) && ('parentSessionId' in by ? r.parentSessionId === by.parentSessionId : 'model' in by ? r.model === by.model : r.spaceId === by.spaceId));
  }
  async markParentWrapped(_t: string, parent: string) {
    this.wrapped.add(parent);
  }
  async wrappedParents(_t: string, spaceId?: string) {
    return [...this.wrapped].filter((id) => {
      const p = this.sessions?.rows.get(id);
      return p !== undefined && ['starting', 'active'].includes(p.status) && (spaceId === undefined || p.spaceId === spaceId);
    });
  }
  /** 4.10a re-review 2: the cross-tenant sweep of wrapped live root sessions (ids only). */
  async wrappedAll(limit: number) {
    return [...this.wrapped].filter((id) => ['starting', 'active'].includes(this.sessions?.rows.get(id)?.status ?? '')).slice(0, limit).map((id) => ({ tenantId: T, id }));
  }
  async toExpire() {
    return [...this.rows.values()].filter((r) => ['starting', 'running'].includes(r.status) && r.deadlineAt.getTime() <= Date.now()).map((r) => ({ tenantId: r.tenantId, id: r.id }));
  }
  async unfinished(_limit?: number) {
    return [...this.rows.values()].filter((r) => ['starting', 'running', 'sealing'].includes(r.status)).map((r) => ({ tenantId: r.tenantId, id: r.id }));
  }
}

/** A kernel driver whose prompts are answered by the test (`answer`), recording what it was asked. */
class Driver {
  opened: OpenSessionRequest[] = [];
  prompts: { sessionId: string; text: string }[] = [];
  cancelled: string[] = [];
  closed: string[] = [];
  pending = new Map<string, (stop: string) => void>();
  private n = 0;
  async openSession(r: OpenSessionRequest) {
    this.opened.push(r);
    return { sessionId: `k${++this.n}` };
  }
  prompt(sessionId: string, text: string) {
    this.prompts.push({ sessionId, text });
    return new Promise<{ stopReason: 'end_turn' | 'cancelled' | 'error' }>((resolve) => this.pending.set(sessionId, (stop) => resolve({ stopReason: stop as 'end_turn' })));
  }
  async cancel(id: string) {
    this.cancelled.push(id);
    this.pending.get(id)?.('cancelled');
  }
  async closeSession(id: string) {
    this.closed.push(id);
  }
}

interface Opts {
  parentClass?: SessionRecord['instanceClass'];
  model?: string | undefined;
  presetRoutes?: { executor?: string };
  /** Absent: a human turn `turn-0`; `null`: no known turn. */
  turn?: { id: string; origin: 'human' | 'executor' } | null;
  /** Model-facing names of mounted tools (kernel review M1: another dialect's naming). */
  naming?: (mount: string, tool: string) => string;
  auditFails?: (e: AuditEvent) => boolean;
  perSessionModel?: boolean;
  seal?: (text: string) => SealOutcome;
  deliverOk?: boolean;
  catalogEgress?: boolean;
  /** Spec 024 batch B: the parent's recorded data mounts (absent: no data mount source). */
  parentMounts?: { mountId: string; installId: string; versionSource: 'platform' | 'tenant'; versionId: string; archiveSha256: string; server: string; row: string }[];
}

async function setup(o: Opts = {}) {
  const sessions = new MemorySessions();
  await sessions.insert({ id: PARENT, tenantId: T, spaceId: SPACE, memberId: MEMBER, instanceId: PARENT_INSTANCE, purpose: 'clinical', preset: null, ...(o.presetRoutes ? { presetRoutes: o.presetRoutes } : {}) });
  await sessions.activate(T, PARENT, 'kp');
  sessions.rows.get(PARENT)!.instanceClass = o.parentClass === undefined ? 'personal' : o.parentClass;
  const store = new MemoryExecutors();
  store.sessions = sessions;
  const catalog = new Map([['local-exec', { egress: o.catalogEgress ?? false, backend: 'local' }], ['local-orch', { egress: false, backend: 'local' }]]);
  const closed: string[] = [];
  const recordedMounts: { sessionId: string; mounts: { mountId: string; server: string }[]; kernelVersion: string }[] = [];
  const eventStore = new MemoryEvents();
  const events = new EventLog(eventStore);
  const credStore = new MemoryCredentialStore();
  const credentials = new CredentialService(credStore, testSuite());
  const driver = new Driver();
  const listeners: ((i: string, e: HarnessEvent) => void)[] = [];
  const failures: ((t: string, i: string) => Promise<void> | void)[] = [];
  const work: { prepared: { instructions: string }[]; removed: string[] } = { prepared: [], removed: [] };
  const released: string[] = [];
  const pool = {
    acquireExecutor: async () => ({ instanceId: POOL, driver: driver as unknown as KernelDriver, routing: o.perSessionModel === false ? 'shared' : 'per-session', host: 'http://rh-exec-1.0.0' }),
    prepareExecutorWork: async (_i: string, _t: string, e: string, input: { instructions: string }) => (work.prepared.push(input), `/var/lib/guling/executor-work/${T}/${e}`),
    removeExecutorWork: async (_h: string, _t: string, e: string) => void work.removed.push(e),
    release: async (_t: string, i: string) => void released.push(i),
    onKernelEvent: (l: (i: string, e: HarnessEvent) => void) => void listeners.push(l),
    onInstanceFailure: (l: (t: string, i: string) => Promise<void> | void) => void failures.push(l),
    purgeExecutorWork: async () => 0,
  } as unknown as RuntimePool;
  const fake = new FakeKernelAdapter({ perSessionModel: o.perSessionModel ?? true });
  const adapter = o.naming === undefined ? fake : Object.assign(Object.create(fake) as FakeKernelAdapter, { mountedToolName: o.naming });
  const kernels = { resolve: (_v: string, cls?: string) => (cls === 'executor' ? { adapter, host: 'http://rh-exec-1.0.0' } : undefined) } as unknown as KernelRegistry;
  const audits: AuditEvent[] = [];
  const delivered: { text: string; extra: unknown }[] = [];
  const sealed: string[] = [];
  const dropped: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const svc = new ExecutorService({
    store,
    sessions,
    events,
    pool,
    kernels,
    credentials,
    env: {
      kernelVersionFor: async () => '1.0.0',
      spaceConfig: async () => ({ modelRoute: 'model' in o && o.model === undefined ? {} : { executor: o.model ?? 'local-exec', orchestrator: 'local-orch' }, toolAllowlist: { doctor: ['synth_patient_search'] } }),
      rolesOf: async () => ['member', 'doctor'],
      executorProfile: async (_t, _s, m) => KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'K', models: [{ id: m }], defaultModel: m } }),
      catalog: async () => catalog,
      backends: new Map([['local', { egress: false }]]),
      toolBusUrl: 'http://172.30.20.30:8091/mcp',
      credentialHeader: 'x-guling-session',
      instructionRootMarker: '.guling-root',
      ...(o.parentMounts === undefined ? {} : {
        dataMounts: {
          recorded: async (_t: string, sessionId: string) => (sessionId === PARENT ? o.parentMounts! : []),
          record: async (_t: string, sessionId: string, mounts: readonly { mountId: string; server: string }[], kernelVersion: string) => void recordedMounts.push({ sessionId, mounts: [...mounts], kernelVersion }),
        },
      }),
    },
    parents: {
      turnOf: () => (o.turn === null ? undefined : (o.turn ?? { id: 'turn-0', origin: 'human' })),
      recovering: async () => false,
      deliver: async (_t, _s, text, extra) => (delivered.push({ text, extra }), o.deliverOk ?? true),
      closeForRouteLock: async (_t, id) => {
        closed.push(id);
        sessions.rows.get(id)!.status = 'closed';
      },
    },
    dataPlane: {
      seal: async (_t, _id, text) => (sealed.push(text), o.seal ? o.seal(text) : { status: 'sealed', mode: 'C', text: '{"rows":[]}', replaced: 0, truncated: false, rows: 0 }),
      dropLedger: async (_t, id) => void dropped.push(id),
    },
    audit: { record: async (e) => { if (o.auditFails?.(e)) throw new Error('audit down'); audits.push(e); } },
    log: (e) => void logs.push(e),
  });
  const ctx = { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: PARENT, instanceId: PARENT_INSTANCE };
  const start = (over: { executorId?: string; task?: string; tools?: string[] } = {}) => svc.start(ctx, { executorId: over.executorId ?? crypto.randomUUID(), task: over.task ?? '整理 3 病区新入院', ...(over.tools ? { tools: over.tools } : {}) });
  const emit = (e: HarnessEvent) => listeners.forEach((l) => l(POOL, e));
  // oxlint-disable-next-line unicorn/consistent-function-scoping
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return { svc, start, store, sessions, eventStore, credStore, driver, work, released, audits, delivered, sealed, dropped, emit, settle, failures, logs, catalog, closed, recordedMounts };
}

describe('REQ-KER-003 委派（AC2、AC21、AC29）', () => {
  it('REQ-KER-003 委派：读库判定根会话、执行者池实例上的子会话、执行模型、派生凭据、激活与审计同事务、审计失败即不创建、幂等', async () => {
    const r = await setup();
    const id = crypto.randomUUID();
    const out = await r.start({ executorId: id });
    expect(out).toEqual({ executorId: id, number: 1, status: 'delegated' });
    const rec = r.store.rows.get(id)!;
    expect(rec).toMatchObject({ status: 'running', parentSessionId: PARENT, model: 'local-exec', routing: 'per-session', inDomainAtStart: true, parentRouteInDomainAtStart: true });
    const child = r.sessions.rows.get(rec.childSessionId)!;
    expect(child).toMatchObject({ parentSessionId: PARENT, instanceId: POOL, memberId: MEMBER, spaceId: SPACE, purpose: 'clinical', status: 'active' });
    // Opened on the pool instance with the execution model; the mount carries the child's credential, bound to the pool instance.
    expect(r.driver.opened[0]).toMatchObject({ model: 'local-exec', workingDirectory: `/var/lib/guling/executor-work/${T}/${id}` });
    expect(r.driver.opened[0]!.toolMounts[0]!.url).toBe(`http://172.30.20.30:8091/mcp/i/${POOL}`);
    const cred = [...r.credStore.rows.values()].find((c) => c.sessionId === rec.childSessionId)!;
    expect(cred).toMatchObject({ parentSessionId: PARENT, instanceId: POOL });
    expect(cred.expiresAt?.getTime()).toBe(rec.deadlineAt.getTime());
    expect(r.audits.find((a) => a.type === 'executor.started')).toMatchObject({ actor: MEMBER, target: rec.childSessionId, after: { parentSessionId: PARENT, executorId: id, number: 1, model: 'local-exec', inDomain: true, routing: 'per-session' } });
    // Idempotent on the executor id; another parent's id is a conflict.
    expect(await r.start({ executorId: id })).toEqual(out);
    expect(r.store.rows.size).toBe(1);
    // A nested caller (the context names a child session) is refused: the database row decides.
    await expect(r.svc.start({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId: rec.childSessionId, instanceId: POOL }, { executorId: crypto.randomUUID(), task: 'x' })).rejects.toMatchObject({ publicCode: 'executor-nested' });

    const failing = await setup({ auditFails: (e) => e.type === 'executor.started' });
    const fid = crypto.randomUUID();
    await expect(failing.start({ executorId: fid })).rejects.toMatchObject({ status: 503, publicCode: 'executor-unavailable' });
    expect(failing.store.rows.get(fid)?.status).toBe('failed');
    expect([...failing.credStore.rows.values()].every((c) => c.parentSessionId === null || c.revoked)).toBe(true);
    expect(failing.driver.closed).toEqual(['k1']);
    expect(failing.released).toEqual([POOL]);
  });

  it('NFR-SEC-004 执行者 task 作为第一条用户消息投递（AC2 的检查不变）', async () => {
    const r = await setup();
    await r.start({ task: '整理 3 病区新入院' });
    expect(r.driver.prompts).toEqual([{ sessionId: 'k1', text: '整理 3 病区新入院' }]);
    expect(JSON.stringify(r.work.prepared)).not.toContain('3 病区');
    expect(JSON.stringify(r.audits)).not.toContain('3 病区');
  });

  it('REQ-KER-003 执行者 AGENTS.md 不含 L3 标记字符', async () => {
    for (const text of [EXECUTOR_INSTRUCTIONS.base, EXECUTOR_INSTRUCTIONS.structured]) {
      expect(text).not.toMatch(/[\u27E6\u27E7]/u);
      expect(containsL3Marker(text)).toBe(false);
    }
    const r = await setup();
    await r.start();
    expect(r.work.prepared[0]!.instructions).not.toMatch(/[\u27E6\u27E7]/u);
  });

  it('REQ-KER-003 执行者 AGENTS.md 只含固定文本', async () => {
    const shared = await setup({ parentClass: 'space' });
    await shared.start({ task: 'TASK-SENTINEL' });
    expect(shared.work.prepared).toEqual([{ instructions: EXECUTOR_INSTRUCTIONS.base, rootMarker: '.guling-root' }]);
    const personal = await setup();
    await personal.start({ task: 'TASK-SENTINEL' });
    expect(personal.work.prepared[0]!.instructions).toBe(`${EXECUTOR_INSTRUCTIONS.base}\n${EXECUTOR_INSTRUCTIONS.structured}`);
  });

  it('REQ-KER-003 创作与试跑实例的父会话不能委派', async () => {
    for (const cls of ['authoring', 'trial', 'executor', null] as const) {
      const r = await setup({ parentClass: cls });
      await expect(r.start()).rejects.toMatchObject({ status: 409, publicCode: 'executor-unsupported-instance' });
      expect(r.driver.opened).toEqual([]);
      expect(r.audits.map((a) => a.type)).toEqual(['executor.refused']);
    }
  });

  it('REQ-KER-003 409 executor-unsupported / not-configured', async () => {
    await expect((await setup({ model: undefined })).start()).rejects.toMatchObject({ publicCode: 'executor-not-configured' });
    // Spec 036 AC12: a preset's executor route wins.
    const preset = await setup({ model: undefined, presetRoutes: { executor: 'local-exec' } });
    await preset.start();
    expect(preset.driver.opened[0]).toMatchObject({ model: 'local-exec' });
  });

  it('REQ-KER-003 全域内退化：不指定模型、model 记为默认模型', async () => {
    const r = await setup({ perSessionModel: false });
    const out = await r.start();
    expect(r.driver.opened[0]).not.toHaveProperty('model');
    expect(r.store.rows.get(out.executorId)).toMatchObject({ routing: 'shared', model: 'local-exec' });
  });
});

describe('REQ-KER-003 限额（AC3）与回合（AC23）', () => {
  it('REQ-KER-003 限额：深度、父会话与成员并发、累计、实例名额、输出上限', async () => {
    const r = await setup();
    await r.start();
    await r.start();
    await expect(r.start()).rejects.toMatchObject({ status: 429, publicCode: 'executor-limit' });
    expect(r.released).toEqual([]); // security review L5: refused before any pool slot was taken
    // Output above 64 KiB: cancelled and failed (output-too-large).
    const o = await setup();
    const { executorId } = await o.start();
    o.emit({ type: 'message.delta', sessionId: 'k1', text: 'x'.repeat(65 * 1024) });
    await o.settle();
    await o.settle();
    expect(o.store.rows.get(executorId)).toMatchObject({ status: 'failed', end: { reason: 'output-too-large' } });
    expect(o.sealed).toEqual([]);
  });

  it('REQ-SES-006 执行者回合中不能再次委派', async () => {
    const r = await setup({ turn: { id: 't1', origin: 'executor' } });
    await expect(r.start()).rejects.toMatchObject({ status: 403, publicCode: 'executor-turn-restricted' });
    expect(r.store.rows.size).toBe(0);
  });

  it('REQ-SES-006 回合未知时委派被拒绝（安全审查 L4）', async () => {
    const r = await setup({ turn: null });
    await expect(r.start()).rejects.toMatchObject({ status: 503, publicCode: 'executor-unavailable' });
    expect(r.store.rows.size).toBe(0);
    expect(r.driver.opened).toEqual([]);
    expect(r.audits.map((a) => a.type)).toEqual(['executor.refused']);
  });

  it('REQ-KER-003 限额在占用池名额之前先粗查（安全审查 L5）', async () => {
    const r = await setup();
    let acquired = 0;
    const pool = (r.svc as unknown as { d: { pool: { acquireExecutor: (...a: unknown[]) => Promise<unknown> } } }).d.pool;
    const original = pool.acquireExecutor.bind(pool);
    pool.acquireExecutor = async (...a: unknown[]) => (acquired++, original(...a));
    await r.start();
    await r.start();
    expect(acquired).toBe(2);
    await expect(r.start()).rejects.toMatchObject({ status: 429, publicCode: 'executor-limit' });
    expect(acquired).toBe(2); // refused before any slot was taken
  });

  it('REQ-KER-003 同一执行者编号并发创建：主键冲突按幂等应答，不删除另一调用的工作目录（安全审查 L3）', async () => {
    const r = await setup();
    const id = crypto.randomUUID();
    // Another call inserts the same id between this call's existence check and its insert.
    r.store.beforeInsert = (row) => {
      r.store.beforeInsert = undefined;
      r.store.rows.set(row.id, { ...row, number: 7, status: 'running', deadlineAt: new Date(Date.now() + 600_000) });
    };
    expect(await r.start({ executorId: id })).toEqual({ executorId: id, number: 7, status: 'delegated' });
    expect(r.work.removed).toEqual([]);
    expect(r.work.prepared).toEqual([]);
    expect(r.released).toEqual([POOL]);
  });

  it('REQ-SES-006 每个人工回合最多委派 4 次', async () => {
    expect(MAX_DELEGATIONS_PER_HUMAN_TURN).toBe(4);
    const r = await setup({ turn: { id: 'turn-1', origin: 'human' } });
    // Four in the turn (finished ones count too); the fifth is refused.
    for (let i = 0; i < 4; i++) {
      const { executorId } = await r.start();
      await r.svc.finish(r.store.rows.get(executorId)!, 'cancelled', { reason: 'user-cancel' }, null);
    }
    await expect(r.start()).rejects.toMatchObject({ status: 429, publicCode: 'executor-delegation-limit' });
    expect([...r.store.rows.values()].every((x) => x.humanTurnId === 'turn-1')).toBe(true);
  });
});

describe('REQ-KER-003 结束（AC10）', () => {
  it('REQ-KER-003 结束：完成、失败、超时、路由变化、取消级联、父会话结束、实例崩溃、server 重启', async () => {
    // Completed: one turn, sealed, delivered as a new parent turn.
    const ok = await setup({ seal: () => ({ status: 'sealed', mode: 'C', text: '{"rows":[{"bed":"3-12"}]}', replaced: 0, truncated: false, rows: 1 }) });
    const a = await ok.start();
    ok.emit({ type: 'message.delta', sessionId: 'k1', text: '{"rows":[{"bed":"3-12"}]}' });
    ok.driver.pending.get('k1')!('end_turn');
    await ok.settle();
    expect(ok.sealed).toEqual(['{"rows":[{"bed":"3-12"}]}']);
    expect(ok.store.rows.get(a.executorId)).toMatchObject({ status: 'completed', end: { reason: 'sealed', mode: 'C' } });
    expect(ok.delivered).toEqual([{ text: '[古灵执行者 #1] 结果：{"rows":[{"bed":"3-12"}]}', extra: { executorId: a.executorId, mode: 'C' } }]);
    expect(ok.work.removed).toEqual([a.executorId]);
    expect(ok.dropped).toEqual([]); // sealing already dropped the ledger
    const child = ok.store.rows.get(a.executorId)!.childSessionId;
    expect(ok.sessions.rows.get(child)!.status).toBe('closed');
    expect([...ok.credStore.rows.values()].filter((c) => c.sessionId === child).every((c) => c.revoked)).toBe(true);

    // Seal refused → failed, the reason delivered.
    const ref = await setup({ seal: () => ({ status: 'refused', reason: 'structured-invalid' }) });
    const b = await ref.start();
    ref.driver.pending.get('k1')!('end_turn');
    await ref.settle();
    expect(ref.store.rows.get(b.executorId)).toMatchObject({ status: 'failed', end: { reason: 'seal-refused:structured-invalid' } });
    expect(ref.delivered[0]!.text).toBe('[古灵执行者 #1] 未能返回结果：结果不符合结构化格式');

    // Kernel error → failed.
    const err = await setup();
    const c = await err.start();
    err.driver.pending.get('k1')!('error');
    await err.settle();
    expect(err.store.rows.get(c.executorId)).toMatchObject({ status: 'failed', end: { reason: 'kernel-error' } });

    // Deadline → cancel then expired.
    const exp = await setup();
    const d = await exp.start();
    await exp.svc.expire(T, d.executorId);
    expect(exp.driver.cancelled).toContain('k1');
    expect(exp.store.rows.get(d.executorId)).toMatchObject({ status: 'expired', end: { reason: 'deadline' } });
    expect(exp.delivered[0]!.text).toBe('[古灵执行者 #1] 已超时');
    expect(exp.dropped).toEqual([d.executorId]);

    // Route change → cancelled (route-changed), delivered.
    const route = await setup();
    const e = await route.start();
    await route.svc.modelChanged(T, 'local-exec');
    expect(route.store.rows.get(e.executorId)).toMatchObject({ status: 'cancelled', end: { reason: 'route-changed' } });
    expect(route.delivered[0]!.text).toBe('[古灵执行者 #1] 执行者因模型路由变化已停止');
    const space = await setup();
    const f = await space.start();
    await space.svc.spaceRouteChanged(T, SPACE);
    expect(space.store.rows.get(f.executorId)!.status).toBe('cancelled');

    // User stop / parent ended → cancelled, nothing delivered.
    const cancel = await setup();
    const g = await cancel.start();
    await cancel.svc.endForParent(T, PARENT, 'user-cancel');
    expect(cancel.store.rows.get(g.executorId)).toMatchObject({ status: 'cancelled', end: { reason: 'user-cancel' } });
    expect(cancel.delivered).toEqual([]);

    // Instance crash → interrupted (never resumed), the parent is told.
    const crash = await setup();
    const h = await crash.start();
    await crash.failures[0]!(T, POOL);
    expect(crash.store.rows.get(h.executorId)).toMatchObject({ status: 'interrupted', end: { reason: 'instance-crashed' } });
    expect(crash.delivered[0]!.text).toBe('[古灵执行者 #1] 执行者 #1 因内核实例异常中断');

    // Server restart: every unfinished executor is interrupted at startup.
    const restart = await setup();
    const i = await restart.start();
    const fresh = new ExecutorService({ ...(restart.svc as unknown as { d: ConstructorParameters<typeof ExecutorService>[0] }).d });
    expect(await fresh.startup()).toBe(1);
    expect(restart.store.rows.get(i.executorId)).toMatchObject({ status: 'interrupted', end: { reason: 'server-restart' } });
  });
});

const sealB = () => ({ status: 'sealed' as const, mode: 'B' as const, text: '⟦L3⟧〔已隐去〕⟦/L3⟧', replaced: 1, truncated: false });
async function deliveredB(o: Opts = {}) {
  const r = await setup({ parentClass: 'space', seal: sealB, ...o });
  const { executorId } = await r.start();
  r.driver.pending.get('k1')!('end_turn');
  await r.settle();
  await r.settle();
  return { r, executorId };
}
describe('NFR-PRIV-002 父会话收到方式 B 后的路由锁（安全审查 M3）', () => {

  it('NFR-PRIV-002 方式 B 先记入父会话再交付；此后路由含可能出域模型即结束父会话', async () => {
    const { r } = await deliveredB();
    expect(r.store.wrapped).toEqual(new Set([PARENT]));
    expect(r.delivered[0]).toMatchObject({ extra: { mode: 'B' } });
    // A route change that keeps everything in the domain leaves the parent alone.
    await r.svc.spaceRouteChanged(T, SPACE);
    expect(r.closed).toEqual([]);
    // The orchestrator's catalog entry turns maybe-egress: the parent is ended (modelChanged and spaceRouteChanged alike).
    r.catalog.set('local-orch', { egress: true, backend: 'local' });
    await r.svc.modelChanged(T, 'local-orch');
    expect(r.closed).toEqual([PARENT]);
    expect(r.logs.some((l) => l.event === 'executor.route-locked')).toBe(true);
  });

  it('NFR-PRIV-002 未收到方式 B 的父会话不受路由锁影响；判定出错即结束', async () => {
    const c = await setup({ parentClass: 'space' });
    await c.start();
    c.driver.pending.get('k1')!('end_turn');
    await c.settle();
    c.catalog.set('local-orch', { egress: true, backend: 'local' });
    await c.svc.modelChanged(T, 'local-orch');
    expect(c.closed).toEqual([]);
    // A failing catalog read while locking: ended (fail closed).
    const { r } = await deliveredB();
    (r.svc as unknown as { d: { env: { catalog: () => Promise<never> } } }).d.env.catalog = () => Promise.reject(new Error('db down'));
    await r.svc.spaceRouteChanged(T, SPACE);
    expect(r.closed).toEqual([PARENT]);
  });

  it('NFR-PRIV-002 路由锁关闭会话失败或会话仍在即报错，不静默放过（4.10a 复审修订 2）', async () => {
    const { r } = await deliveredB();
    r.catalog.set('local-orch', { egress: true, backend: 'local' });
    const parents = (r.svc as unknown as { d: { parents: { closeForRouteLock: (t: string, id: string) => Promise<void> } } }).d.parents;
    // The close "succeeds" but the session is still active: the lock reports failure.
    parents.closeForRouteLock = async () => undefined;
    await expect(r.svc.routeLock(T)).rejects.toThrow(/route lock/);
    await expect(r.svc.modelChanged(T, 'local-orch')).rejects.toThrow(/route lock/);
    // The close itself fails: the error surfaces too.
    parents.closeForRouteLock = async () => Promise.reject(new Error('db down'));
    await expect(r.svc.spaceRouteChanged(T, SPACE)).rejects.toThrow(/route lock/);
    expect(r.logs.some((l) => l.event === 'executor.route-lock-failed')).toBe(true);
  });

  it('NFR-PRIV-002 路由变化时先结束方式 B 父会话，再取消执行者（4.10a 复审修订 2）', async () => {
    const { r } = await deliveredB();
    // A second executor of the same (wrapped) parent is still running.
    await r.start();
    const order: string[] = [];
    const parents = (r.svc as unknown as { d: { parents: { closeForRouteLock: (t: string, id: string) => Promise<void> } } }).d.parents;
    const close = parents.closeForRouteLock;
    parents.closeForRouteLock = async (t, id) => (order.push('lock'), close(t, id));
    const setStatus = r.store.setStatus.bind(r.store);
    r.store.setStatus = async (t, id, from, to, end) => (to === 'cancelled' && order.push('cancel'), setStatus(t, id, from, to, end));
    r.catalog.set('local-exec', { egress: true, backend: 'local' });
    await r.svc.modelChanged(T, 'local-exec');
    expect(order[0]).toBe('lock');
    expect(order).toContain('cancel');
    expect(r.closed).toEqual([PARENT]);
  });

  it('NFR-PRIV-002 启动与定期清扫结束路由已变为可能出域的方式 B 父会话，判定出错同样结束（4.10a 复审修订 2）', async () => {
    // The catalog changed while no change hook ran (e.g. the server was down): the startup sweep ends the parent.
    const { r } = await deliveredB();
    r.catalog.set('local-orch', { egress: true, backend: 'local' });
    const fresh = new ExecutorService({ ...(r.svc as unknown as { d: ConstructorParameters<typeof ExecutorService>[0] }).d });
    await fresh.startup();
    expect(r.closed).toEqual([PARENT]);
    // The periodic sweep does the same.
    const { r: p } = await deliveredB();
    await p.svc.sweep();
    expect(p.closed).toEqual([]); // still all in the domain
    p.catalog.set('local-exec', { egress: true, backend: 'local' });
    await p.svc.sweep();
    expect(p.closed).toEqual([PARENT]);
    // A judgement error (the session cannot be read) ends it too.
    const { r: e } = await deliveredB();
    const get = e.sessions.get.bind(e.sessions);
    let failOnce = true;
    e.sessions.get = async (t, id) => {
      if (failOnce && id === PARENT) {
        failOnce = false;
        throw new Error('db down');
      }
      return get(t, id);
    };
    await e.svc.sweep();
    expect(e.closed).toEqual([PARENT]);
  });

  it('NFR-PRIV-002 交付前路由已变为可能出域：不交付方式 B 的结果并结束父会话', async () => {
    const r = await setup({ parentClass: 'space', seal: sealB });
    await r.start();
    r.catalog.set('local-exec', { egress: true, backend: 'local' }); // changed after creation, before the result
    r.driver.pending.get('k1')!('end_turn');
    await r.settle();
    await r.settle();
    expect(r.closed).toEqual([PARENT]);
    expect(r.delivered).toEqual([]);
  });
});

describe('NFR-PRIV-002 / REQ-SES-006 子会话事件只保留结构并写入父会话事件流（AC11、AC12）', () => {
  it('REQ-SES-006 父会话事件 executor.started / step / ended 与 executorId 关联', async () => {
    const r = await setup();
    const { executorId } = await r.start();
    r.emit({ type: 'tool.call', sessionId: 'k1', toolCallId: 'c1', title: 'mcp__guling__synth_patient_search', toolName: 'mcp__guling__synth_patient_search', status: 'pending', input: { q: 'INPUT-SENTINEL' } });
    r.emit({ type: 'tool.update', sessionId: 'k1', toolCallId: 'c1', status: 'completed', output: 'OUTPUT-SENTINEL' });
    r.emit({ type: 'thought.delta', sessionId: 'k1', text: 'THOUGHT-SENTINEL' });
    r.emit({ type: 'message.delta', sessionId: 'k1', text: 'MESSAGE-SENTINEL' });
    r.emit({ type: 'kernel.unknown', sessionId: 'k1', kind: 'session/update:plan', raw: { x: 'RAW-SENTINEL' } });
    await r.settle();
    r.driver.pending.get('k1')!('end_turn');
    await r.settle();
    const rows = r.eventStore.rows;
    const child = r.store.rows.get(executorId)!.childSessionId;
    expect(rows.every((e) => e.sessionId === PARENT)).toBe(true);
    expect(rows.filter((e) => e.sessionId === child)).toEqual([]);
    expect(rows.map((e) => e.type)).toEqual(['executor.started', 'executor.step', 'executor.step', 'executor.step', 'executor.ended']);
    expect(rows[1]!.payload).toEqual({ executorId, kind: 'tool', toolCallId: 'c1', tool: 'synth_patient_search', status: 'pending' });
    const all = JSON.stringify(rows);
    for (const s of ['INPUT-SENTINEL', 'OUTPUT-SENTINEL', 'THOUGHT-SENTINEL', 'MESSAGE-SENTINEL', 'RAW-SENTINEL']) expect(all).not.toContain(s);
    expect(await r.svc.parentOf(T, child)).toEqual({ parentSessionId: PARENT, executorId });
  });

  it('REQ-SES-006 工具名由适配器的挂载名判定，调用编号只按限定字符集进入父会话（内核审查 M1、安全审查 L9）', async () => {
    const r = await setup({ naming: (m, t) => `${m}.${t}` });
    const { executorId } = await r.start();
    r.emit({ type: 'tool.call', sessionId: 'k1', toolCallId: 'c1', title: 'x', toolName: 'guling.synth_patient_search', status: 'pending' });
    r.emit({ type: 'tool.call', sessionId: 'k1', toolCallId: 'c2', title: 'x', toolName: 'mcp__guling__synth_patient_search', status: 'pending' });
    r.emit({ type: 'tool.call', sessionId: 'k1', toolCallId: '合成姓名 ⟦L3⟧', title: 'x', toolName: 'guling.synth_note', status: 'pending' });
    r.emit({ type: 'tool.update', sessionId: 'k1', toolCallId: '合成姓名 ⟦L3⟧', status: 'completed' });
    await r.settle();
    const steps = r.eventStore.rows.filter((e) => e.type === 'executor.step').map((e) => e.payload as Record<string, unknown>);
    expect(steps.map((p) => p.tool)).toEqual(['synth_patient_search', '<other>', 'synth_note', undefined]);
    expect(steps.every((p) => p.executorId === executorId && /^[A-Za-z0-9._:-]{1,128}$/u.test(String(p.toolCallId)))).toBe(true);
    expect(steps[2]!.toolCallId).toBe(steps[3]!.toolCallId);
    expect(JSON.stringify(steps)).not.toContain('合成姓名');
  });

  it('REQ-AUD-001 执行者审计事件与载荷不含内容', async () => {
    const r = await setup();
    await r.start({ task: 'TASK-SENTINEL' });
    r.emit({ type: 'message.delta', sessionId: 'k1', text: 'MESSAGE-SENTINEL' });
    r.driver.pending.get('k1')!('end_turn');
    await r.settle();
    expect(r.audits.map((a) => a.type)).toEqual(['executor.started', 'executor.ended']);
    const all = JSON.stringify(r.audits);
    expect(all).not.toContain('TASK-SENTINEL');
    expect(all).not.toContain('MESSAGE-SENTINEL');
  });
});

describe('REQ-KER-003 工作目录清理的截止时刻（4.10a 复审修订 4）', () => {
  it('REQ-KER-003 清理只发送保留时长（宿主按自己的时钟算截止时刻），未结束清单达到读取上限时不清理', async () => {
    const r = await setup();
    const { executorId } = await r.start();
    const calls: unknown[][] = [];
    const pool = (r.svc as unknown as { d: { pool: { purgeExecutorWork: (...a: unknown[]) => Promise<number> } } }).d.pool;
    pool.purgeExecutorWork = async (...a: unknown[]) => (calls.push(a), 0);
    await r.svc.purgeWork();
    expect(calls).toEqual([[[{ tenantId: T, executorId }], 60_000]]);
    // A list as long as the read cap may have been cut short: nothing is purged (fail closed).
    r.store.unfinished = async (limit: number) => Array.from({ length: limit }, (_, k) => ({ tenantId: T, id: `00000000-0000-4000-8000-${String(k).padStart(12, '0')}` }));
    calls.length = 0;
    expect(await r.svc.purgeWork()).toBe(0);
    expect(calls).toEqual([]);
    expect(r.logs.some((l) => l.event === 'executor.work-purge-skipped')).toBe(true);
  });
});

describe('REQ-DP-009 执行者的数据挂载（规格 024 AC26，server 一侧）', () => {
  const m1 = { mountId: 'abcdefghijklmnop', installId: 'i1', versionSource: 'tenant' as const, versionId: 'v1', archiveSha256: 'a'.repeat(64), server: 'synth', row: 'r1' };
  const m2 = { mountId: 'qrstuvwxyz234567', installId: 'i2', versionSource: 'tenant' as const, versionId: 'v2', archiveSha256: 'b'.repeat(64), server: 'lab', row: 'r2' };

  it('REQ-DP-009 执行者的数据挂载为父会话挂载与委派工具的交集：记入子会话并在执行者池实例上与 guling 一同挂载', async () => {
    const r = await setup({ parentMounts: [m1, m2] });
    const { executorId } = await r.start();
    const child = r.store.rows.get(executorId)!.childSessionId;
    expect(r.recordedMounts).toEqual([{ sessionId: child, mounts: [m1, m2], kernelVersion: '1.0.0' }]);
    const mounts = r.driver.opened[0]!.toolMounts;
    expect(mounts.map((m) => m.name)).toEqual(['guling', 'synth', 'lab']);
    expect(mounts[1]!.url).toBe(`http://172.30.20.30:8091/mcp/i/${POOL}/d/${m1.mountId}`);
    // Every mount carries the executor's own credential.
    expect(new Set(mounts.map((m) => JSON.stringify(m.headers))).size).toBe(1);
    // A delegation subset naming one data tool: only that mount; a data tool of a mount the parent does not have is refused.
    const sub = await setup({ parentMounts: [m1, m2] });
    await sub.start({ tools: [`dp.${m1.mountId}.count_by_ward`] });
    expect(sub.recordedMounts[0]!.mounts).toEqual([m1]);
    expect(sub.driver.opened[0]!.toolMounts.map((m) => m.name)).toEqual(['guling', 'synth']);
    const bad = await setup({ parentMounts: [m1] });
    await expect(bad.start({ tools: ['dp.zzzzzzzzzzzzzzzz.x'] })).rejects.toMatchObject({ publicCode: 'executor-tools-invalid' });
    // Without a data mount source the executor has the guling mount only.
    const none = await setup();
    await none.start();
    expect(none.driver.opened[0]!.toolMounts.map((m) => m.name)).toEqual(['guling']);
  });

  it('REQ-SES-006 执行者步骤中数据挂载的工具名按适配器的挂载名判定', async () => {
    const r = await setup({ parentMounts: [m1] });
    await r.start();
    r.emit({ type: 'tool.call', sessionId: 'k1', toolCallId: 'c1', title: 'x', toolName: 'mcp__synth__count_by_ward', status: 'pending' });
    await r.settle();
    const steps = r.eventStore.rows.filter((e) => e.type === 'executor.step');
    expect(steps.at(-1)).toMatchObject({ payload: { tool: `dp.${m1.mountId}.count_by_ward` } });
  });
});
