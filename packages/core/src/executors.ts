// Executor service (spec 024 batch A, ADR-0012 / ADR-0029 / ADR-0044): the server side of executors. An executor runs in
// the executor pool only (coordinator decision 5), on a one-shot working directory whose AGENTS.md holds fixed text; its
// `task` is the session's first user message (AC29). Its content (model output, tool arguments and results) is never
// stored: the parent's event stream gets structure only (AC11), the sealed result arrives as a new parent turn (AC23).
import { executorModelRouting, type HarnessEvent, type KernelDriver, type KernelProfile, type ToolMount } from '@guling/kernel-port';
import { auditOrAlert, directTransactor, type AuditSink, type Transactor } from './audit.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { CredentialService } from './credentials.ts';
import { DomainError } from './errors.ts';
import { classifyModelDomain, routeInDomain, type BackendDomains, type CatalogDomainRow } from './model-domain.ts';
import type { ReturnMode } from './personal-instances.ts';
import type { KernelRegistry, RuntimePool } from './runtime-pool.ts';
import { executorUnavailable } from './runtime-pool.ts';
import type { EventLog, Purpose, SessionRecord, SessionStore } from './sessions.ts';
import { SEAL_REFUSAL_TEXT, type SealOutcome } from './executor-seal.ts';

/** AC23 (review H1): delegations per human turn (that turn and the executor turns it causes together). */
export const MAX_DELEGATIONS_PER_HUMAN_TURN = 4;

/** AC3 fixed limits (not configurable per space, spec "不做"). */
export const EXECUTOR_RUN_LIMITS = {
  runningPerParent: 2,
  runningPerMember: 4,
  totalPerParent: 20,
  deadlineMs: 10 * 60_000,
  outputBytes: 64 * 1024,
  deliveryRetryMs: 5_000,
} as const;

/**
 * The executor's AGENTS.md (AC29: fixed text only, never the delegator's input). Only the wording differs by whether the
 * parent's route stayed in the domain at creation; safety comes from sealing, not from these words.
 */
export const EXECUTOR_INSTRUCTIONS = {
  base: [
    '# 古灵执行者',
    '你是古灵平台托管的执行者，只负责按用户消息中的任务取数与整理，不写入、不提问、不再委派。',
    '用句柄（h_ 开头）指代患者；不要复述姓名、证件号、联系方式等标识。',
    '完成后直接给出整理结果。',
  ].join('\n'),
  structured: '看到带 ⟦L3⟧ 标记的数据后，最终只输出 {"rows":[…]} 形式的 JSON：键用工具结果中的字段名，值原样取自工具结果，不写任何其他文字。',
} as const;

export const executorInstructions = (parentRouteInDomain: boolean, structuredOnly: boolean): string => (parentRouteInDomain && !structuredOnly ? EXECUTOR_INSTRUCTIONS.base : `${EXECUTOR_INSTRUCTIONS.base}\n${EXECUTOR_INSTRUCTIONS.structured}`);

export type ExecutorStatus = 'starting' | 'running' | 'sealing' | 'completed' | 'failed' | 'expired' | 'cancelled' | 'interrupted';
const LIVE: ExecutorStatus[] = ['starting', 'running', 'sealing'];

export interface ExecutorRecord {
  id: string;
  tenantId: string;
  parentSessionId: string;
  childSessionId: string;
  number: number;
  memberId: string;
  spaceId: string;
  routing: 'per-session' | 'shared';
  model: string;
  inDomainAtStart: boolean;
  parentRouteInDomainAtStart: boolean;
  tools: string[] | null;
  humanTurnId: string | null;
  status: ExecutorStatus;
  deadlineAt: Date;
  l3Served?: boolean;
}

export interface ExecutorEnd {
  reason: string;
  mode?: ReturnMode;
  replaced?: number;
  truncated?: boolean;
  rows?: number;
}

/** Spec 024 design "ExecutorStore" (RLS; tenant transactions through the Transactor). */
export interface ExecutorStore {
  get(tenantId: string, id: string): Promise<ExecutorRecord | undefined>;
  byChild(tenantId: string, childSessionId: string): Promise<ExecutorRecord | undefined>;
  /**
   * Inside the caller's transaction: the member's advisory lock, the parent row `for update`, then the counts (running per
   * parent and member, total per parent, delegations in the human turn) and the next number.
   */
  lockAndCount(tenantId: string, memberId: string, parentSessionId: string, humanTurnId: string | null): Promise<{ runningParent: number; runningMember: number; totalParent: number; inTurn: number; nextNumber: number }>;
  insert(r: Omit<ExecutorRecord, 'status' | 'deadlineAt' | 'l3Served'>): Promise<{ deadlineAt: Date }>;
  /** Conditional update; false when the status is not in `from`. */
  setStatus(tenantId: string, id: string, from: readonly ExecutorStatus[], to: ExecutorStatus, end?: ExecutorEnd): Promise<boolean>;
  running(tenantId: string, by: { parentSessionId: string } | { model: string } | { spaceId: string }): Promise<ExecutorRecord[]>;
  /** Cross-tenant (security definer, ids only). */
  toExpire(limit: number): Promise<{ tenantId: string; id: string }[]>;
  unfinished(limit: number): Promise<{ tenantId: string; id: string }[]>;
}

/** What the server needs to know about the executor's environment (composition root). */
export interface ExecutorEnvironment {
  kernelVersionFor(tenantId: string, spaceId: string): Promise<string>;
  /** The space's stored config (modelRoute, toolAllowlist). */
  spaceConfig(tenantId: string, spaceId: string): Promise<{ modelRoute: { orchestrator?: string; executor?: string }; toolAllowlist: Record<string, string[]> } | undefined>;
  /** The member's effective roles in the space now (member ∪ grant); undefined = can no longer enter. */
  rolesOf(tenantId: string, memberId: string, spaceId: string): Promise<readonly string[] | undefined>;
  /** The executor pool instance's profile: only the execution model, as default (design revision 1). */
  executorProfile(tenantId: string, spaceId: string, model: string): Promise<KernelProfile>;
  /** Catalog rows by model name (domain judgement, AC6). */
  catalog(tenantId: string): Promise<ReadonlyMap<string, CatalogDomainRow>>;
  backends: BackendDomains;
  /** The data plane's tool bus base URL on the kernel network (`${TOOL_BUS_URL}/i/<instance>`). */
  toolBusUrl: string;
  credentialHeader: string;
  instructionRootMarker: string;
}

/** The session layer's view of the parent (implemented by SessionService). */
export interface ExecutorParentPort {
  /** The parent's current turn (id and source), undefined outside a turn. */
  turnOf(sessionId: string): { id: string; origin: 'human' | 'executor' } | undefined;
  recovering(tenantId: string, sessionId: string): Promise<boolean>;
  /** Queues the result as a new parent turn (`origin: executor`); false when the parent is not active or the queue is full. */
  deliver(tenantId: string, sessionId: string, text: string, extra: { executorId: string; mode?: ReturnMode }): Promise<boolean>;
}

/** The data plane's sealing and ledger endpoints (service token with executorId / tenantId claims). */
export interface ExecutorDataPlane {
  seal(tenantId: string, executorId: string, text: string): Promise<SealOutcome>;
  dropLedger(tenantId: string, executorId: string): Promise<void>;
}

interface Running {
  rec: ExecutorRecord;
  instanceId: string;
  host: string;
  kernelSessionId: string | null;
  driver: KernelDriver;
  output: string[];
  outputBytes: number;
  overflow: boolean;
  steps: Map<string, string>;
  timer?: NodeJS.Timeout;
  finishing?: Promise<void>;
}

const BUS_TOOL = /^[a-z][a-z0-9_-]{0,95}$/;
const fail = (code: ConstructorParameters<typeof DomainError>[0], message: string, publicCode: string) => new DomainError(code, message, { publicCode });

/** Delivered texts (AC10). */
const prefix = (n: number) => `[古灵执行者 #${n}]`;
export const EXECUTOR_DELIVERY = {
  result: (n: number, text: string) => `${prefix(n)} 结果：${text}`,
  empty: (n: number) => `${prefix(n)} 结果：执行者 #${n} 没有返回内容`,
  refused: (n: number, reason: string) => `${prefix(n)} 未能返回结果：${reason}`,
  expired: (n: number) => `${prefix(n)} 已超时`,
  routeChanged: (n: number) => `${prefix(n)} 执行者因模型路由变化已停止`,
  crashed: (n: number) => `${prefix(n)} 执行者 #${n} 因内核实例异常中断`,
} as const;

export class ExecutorService {
  private readonly d: {
    store: ExecutorStore;
    sessions: Pick<SessionStore, 'get' | 'insert' | 'activate' | 'setStatus'>;
    events: EventLog;
    pool: RuntimePool;
    kernels: KernelRegistry;
    credentials: CredentialService;
    env: ExecutorEnvironment;
    parents: ExecutorParentPort;
    dataPlane: ExecutorDataPlane;
    audit: AuditSink;
    tx?: Transactor;
    clock?: Clock;
    log?: (e: Record<string, unknown>) => void;
  };
  private readonly tx: Transactor;
  private readonly clock: Clock;
  private readonly log: (e: Record<string, unknown>) => void;
  /** executor id → running state; (instance, kernel session) → executor id. */
  private readonly running = new Map<string, Running>();
  private readonly byKernel = new Map<string, string>();
  private sweeper: NodeJS.Timeout | undefined;

  constructor(deps: ExecutorService['d']) {
    this.d = deps;
    this.tx = deps.tx ?? directTransactor;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => undefined);
    deps.pool.onKernelEvent((instanceId, event) => void this.onKernelEvent(instanceId, event));
    deps.pool.onInstanceFailure((tenantId, instanceId) => this.instanceFailed(tenantId, instanceId));
  }

  /**
   * AC2 / AC3 / AC21–AC23 / AC29: creates and starts an executor for the calling root session (the data plane already
   * judged the call, neutralised and reviewed `task`). The root session is read from the database, never from the request.
   */
  async start(ctx: { tenantId: string; memberId: string; spaceId: string; sessionId: string; instanceId: string }, input: { executorId: string; task: string; tools?: string[] }): Promise<{ executorId: string; number: number; status: 'delegated' }> {
    const { tenantId } = ctx;
    const parent = await this.d.sessions.get(tenantId, ctx.sessionId);
    if (parent === undefined || parent.memberId !== ctx.memberId || parent.spaceId !== ctx.spaceId || parent.instanceId !== ctx.instanceId) throw new DomainError('not-found', '会话不存在或已结束');
    if ((parent.parentSessionId ?? null) !== null) throw fail('forbidden', '执行者会话不能使用该工具', 'executor-nested');
    if (parent.status !== 'active' || parent.expiresAt <= this.clock.now()) throw new DomainError('not-found', '会话不存在或已结束');
    if (await this.d.parents.recovering(tenantId, parent.id)) throw executorUnavailable();
    const existing = await this.d.store.get(tenantId, input.executorId);
    if (existing !== undefined) {
      if (existing.parentSessionId !== parent.id) throw fail('conflict', '执行者编号冲突', 'executor-id-conflict');
      return { executorId: existing.id, number: existing.number, status: 'delegated' };
    }
    // AC22: authoring and trial parents never delegate (no same-instance exception for any class).
    if (parent.instanceClass !== 'personal' && parent.instanceClass !== 'space') return this.refuseAudited(parent, input.executorId, fail('conflict', '当前会话不提供执行者', 'executor-unsupported-instance'));
    const turn = this.d.parents.turnOf(parent.id);
    if (turn?.origin === 'executor') return this.refuseAudited(parent, input.executorId, fail('forbidden', '执行者回合中不能再委派或发起需要审批的操作', 'executor-turn-restricted'));
    const config = await this.d.env.spaceConfig(tenantId, parent.spaceId);
    if (config === undefined) throw new DomainError('not-found', '空间不存在');
    // T017 (spec 036 AC12): a preset session's executor route wins; tools inherit the preset snapshot.
    const model = parent.presetRoutes?.executor ?? config.modelRoute.executor;
    if (model === undefined) throw fail('conflict', '当前会话不提供执行者', 'executor-not-configured');
    const kernelVersion = await this.d.env.kernelVersionFor(tenantId, parent.spaceId);
    const binding = this.d.kernels.resolve(kernelVersion, 'executor');
    if (binding === undefined) throw executorUnavailable();
    const routing = executorModelRouting(binding.adapter.capabilities);
    if (routing === 'none') throw fail('conflict', '当前会话不提供执行者', 'executor-unsupported');
    // AC2 tools: the requested subset, kept as asked; it must meet the member's current allowlist (∩ preset tools).
    const roles = await this.d.env.rolesOf(tenantId, parent.memberId, parent.spaceId);
    if (roles === undefined) throw new DomainError('not-found', '会话不存在或已结束');
    const tools = input.tools === undefined ? null : [...new Set(input.tools)];
    if (tools !== null) {
      const allowed = new Set(roles.flatMap((r) => config.toolAllowlist[r] ?? []));
      const usable = tools.filter((t) => allowed.has(t) && (parent.presetTools == null || parent.presetTools.includes(t)));
      if (tools.length === 0 || tools.length > 20 || usable.length === 0) throw fail('invalid', '委派的工具都不可用', 'executor-tools-invalid');
    }
    const catalog = await this.d.env.catalog(tenantId);
    const inDomain = classifyModelDomain(model, catalog.get(model), this.d.env.backends) === 'in-domain';
    const route = { ...(parent.presetRoutes?.orchestrator ?? config.modelRoute.orchestrator) === undefined ? {} : { orchestrator: parent.presetRoutes?.orchestrator ?? config.modelRoute.orchestrator }, executor: model };
    const parentRouteInDomain = routeInDomain(route, catalog, this.d.env.backends);
    const profile = await this.d.env.executorProfile(tenantId, parent.spaceId, model);

    // Pool slot first (AC21: 503 without room, never another class), then the rows under the member lock.
    const slot = await this.d.pool.acquireExecutor({ tenantId, spaceId: parent.spaceId, kernelVersion, profile, model });
    const childId = crypto.randomUUID();
    let rec: ExecutorRecord | undefined;
    let kernelSessionId: string | null = null;
    const cleanup = async () => {
      if (kernelSessionId !== null) await slot.driver.closeSession(kernelSessionId).catch(() => undefined);
      if (rec !== undefined) {
        await this.d.credentials.revokeSession(tenantId, childId).catch((e: unknown) => this.log({ level: 'alert', event: 'credential.revoke-failed', tenantId, sessionId: childId, error: String(e) }));
        await this.d.store.setStatus(tenantId, rec.id, LIVE, 'failed', { reason: 'start-failed' }).catch(() => undefined);
        await this.d.sessions.setStatus(tenantId, childId, 'closed').catch(() => undefined);
      }
      await this.d.pool.removeExecutorWork(slot.host, tenantId, input.executorId).catch(() => undefined);
      await this.d.pool.release(tenantId, slot.instanceId);
    };
    try {
      rec = await this.tx.inTenant(tenantId, async () => {
        const c = await this.d.store.lockAndCount(tenantId, parent.memberId, parent.id, turn?.id ?? null);
        if (turn !== undefined && c.inTurn >= MAX_DELEGATIONS_PER_HUMAN_TURN) throw fail('rate-limited', '本回合委派次数已达上限', 'executor-delegation-limit');
        if (c.runningParent >= EXECUTOR_RUN_LIMITS.runningPerParent || c.runningMember >= EXECUTOR_RUN_LIMITS.runningPerMember || c.totalParent >= EXECUTOR_RUN_LIMITS.totalPerParent) throw fail('rate-limited', '同时运行的执行者过多，请稍后再试', 'executor-limit');
        await this.d.sessions.insert({ id: childId, tenantId, spaceId: parent.spaceId, memberId: parent.memberId, instanceId: slot.instanceId, purpose: parent.purpose as Purpose, preset: null, parentSessionId: parent.id, expiresAt: new Date(this.clock.now().getTime() + EXECUTOR_RUN_LIMITS.deadlineMs) });
        const row = { id: input.executorId, tenantId, parentSessionId: parent.id, childSessionId: childId, number: c.nextNumber, memberId: parent.memberId, spaceId: parent.spaceId, routing, model, inDomainAtStart: inDomain, parentRouteInDomainAtStart: parentRouteInDomain, tools, humanTurnId: turn?.origin === 'human' ? turn.id : null };
        const { deadlineAt } = await this.d.store.insert(row);
        return { ...row, status: 'starting' as const, deadlineAt };
      });
      const r = rec;
      const credential = await this.d.credentials.issue({ tenantId, memberId: parent.memberId, spaceId: parent.spaceId, sessionId: childId, instanceId: slot.instanceId, parentSessionId: parent.id }, { expiresAt: r.deadlineAt });
      // AC29: fixed AGENTS.md (the personal parent only ever gets mode C, so its executor is told to answer structured).
      const workingDirectory = await this.d.pool.prepareExecutorWork(slot.instanceId, tenantId, r.id, { instructions: executorInstructions(parentRouteInDomain, parent.instanceClass === 'personal'), rootMarker: this.d.env.instructionRootMarker });
      const mounts: ToolMount[] = [{ name: 'guling', url: `${this.d.env.toolBusUrl.replace(/\/+$/, '')}/i/${slot.instanceId}`, headers: { [this.d.env.credentialHeader]: credential } }];
      kernelSessionId = (await slot.driver.openSession({ workingDirectory, toolMounts: mounts, ...(routing === 'per-session' ? { model } : {}) })).sessionId;
      const ksid = kernelSessionId;
      // Activation and its audit commit together: no audit, no executor (AC2).
      await this.tx.inTenant(tenantId, async () => {
        if (!(await this.d.sessions.activate(tenantId, childId, ksid))) throw executorUnavailable();
        if (!(await this.d.store.setStatus(tenantId, r.id, ['starting'], 'running'))) throw executorUnavailable();
        await this.d.audit.record({ type: 'executor.started', tenantId, actor: parent.memberId, target: childId, after: { parentSessionId: parent.id, executorId: r.id, number: r.number, model, inDomain, routing, toolsRequested: tools ?? [], deadlineAt: r.deadlineAt.toISOString() } });
      });
      r.status = 'running';
      const run: Running = { rec: r, instanceId: slot.instanceId, host: slot.host, kernelSessionId: ksid, driver: slot.driver, output: [], outputBytes: 0, overflow: false, steps: new Map() };
      this.running.set(r.id, run);
      this.byKernel.set(`${slot.instanceId}\u0000${ksid}`, r.id);
      const ceiling = this.ceilingOf(parent.purpose, inDomain, roles);
      await this.d.events.append(tenantId, parent.id, 'executor.started', { executorId: r.id, number: r.number, model, ceiling }).catch(() => undefined);
      const deadline = Math.max(0, r.deadlineAt.getTime() - this.clock.now().getTime());
      run.timer = setTimeout(() => void this.expire(r.tenantId, r.id), deadline);
      run.timer.unref?.();
      void this.run(run, input.task);
      return { executorId: r.id, number: r.number, status: 'delegated' };
    } catch (error) {
      await cleanup();
      if (error instanceof DomainError) throw error;
      this.log({ level: 'alert', event: 'executor.start-failed', tenantId, error: String(error) });
      throw executorUnavailable();
    }
  }

  /** AC12: the ceiling label (display only): the purpose's executor level, by the domain judgement at creation. */
  private ceilingOf(purpose: string, inDomain: boolean, _roles: readonly string[]): 'L1' | 'L2' | 'L3' {
    const table: Record<string, { root: 'L1' | 'L2'; domain: 'L1' | 'L2' | 'L3' }> = { clinical: { root: 'L2', domain: 'L3' }, qc_audit: { root: 'L2', domain: 'L2' }, research: { root: 'L1', domain: 'L1' } };
    const p = table[purpose] ?? { root: 'L1', domain: 'L1' };
    return inDomain ? p.domain : p.root;
  }

  private async refuseAudited(parent: SessionRecord, executorId: string, error: DomainError): Promise<never> {
    await auditOrAlert(this.d.audit, { type: 'executor.refused', tenantId: parent.tenantId, actor: parent.memberId, target: parent.id, after: { executorId, code: error.publicCode } }, this.log);
    throw error;
  }

  /** AC29: `task` is the first (and only) user message; one turn, then sealing. */
  private async run(run: Running, task: string): Promise<void> {
    let stop: string;
    try {
      stop = (await run.driver.prompt(run.kernelSessionId!, task)).stopReason;
    } catch {
      stop = 'error';
    }
    if (run.finishing !== undefined) return;
    if (run.overflow) return this.finish(run.rec, 'failed', { reason: 'output-too-large' }, EXECUTOR_DELIVERY.refused(run.rec.number, '输出过长'));
    if (stop !== 'end_turn') return this.finish(run.rec, 'failed', { reason: 'kernel-error' }, EXECUTOR_DELIVERY.refused(run.rec.number, '执行者运行出错'));
    const text = run.output.join('');
    run.output = [];
    if (!(await this.d.store.setStatus(run.rec.tenantId, run.rec.id, ['running'], 'sealing'))) return;
    run.rec.status = 'sealing';
    let sealed: SealOutcome;
    try {
      sealed = await this.d.dataPlane.seal(run.rec.tenantId, run.rec.id, text);
    } catch {
      sealed = { status: 'refused', reason: 'unavailable' };
    }
    if (sealed.status === 'refused') return this.finish(run.rec, 'failed', { reason: `seal-refused:${sealed.reason}` }, EXECUTOR_DELIVERY.refused(run.rec.number, SEAL_REFUSAL_TEXT[sealed.reason]), undefined, true);
    const delivered = sealed.text.trim() === '' && sealed.mode !== 'C' ? EXECUTOR_DELIVERY.empty(run.rec.number) : EXECUTOR_DELIVERY.result(run.rec.number, sealed.text);
    return this.finish(run.rec, 'completed', { reason: 'sealed', mode: sealed.mode, replaced: sealed.replaced, truncated: sealed.truncated, ...(sealed.rows === undefined ? {} : { rows: sealed.rows }) }, delivered, sealed.mode, true);
  }

  /**
   * AC10: every end does the same (ADR-0016 exception path: always takes effect; the audit rides along, failures alert):
   * revoke, status, `executor.ended`, close the kernel session, release the slot, remove the working directory, drop the
   * ledger (cancel paths), the parent event, then the delivery.
   */
  async finish(rec: ExecutorRecord, status: Exclude<ExecutorStatus, 'starting' | 'running' | 'sealing'>, end: ExecutorEnd, deliver: string | null, mode?: ReturnMode, sealed = false): Promise<void> {
    const run = this.running.get(rec.id);
    if (run?.finishing !== undefined) return run.finishing;
    const work = (async () => {
      const { tenantId } = rec;
      await this.d.credentials.revokeSession(tenantId, rec.childSessionId).catch((e: unknown) => this.log({ level: 'alert', event: 'credential.revoke-failed', tenantId, sessionId: rec.childSessionId, error: String(e) }));
      const moved = await this.tx
        .inTenant(tenantId, async () => {
          if (!(await this.d.store.setStatus(tenantId, rec.id, LIVE, status, end))) return false;
          await this.d.sessions.setStatus(tenantId, rec.childSessionId, 'closed');
          await auditOrAlert(this.d.audit, { type: 'executor.ended', tenantId, actor: 'system', target: rec.childSessionId, after: { executorId: rec.id, parentSessionId: rec.parentSessionId, status, reason: end.reason, durationMs: Math.max(0, this.clock.now().getTime() - (rec.deadlineAt.getTime() - EXECUTOR_RUN_LIMITS.deadlineMs)) } }, this.log);
          return true;
        })
        .catch((e: unknown) => (this.log({ level: 'alert', event: 'executor.end-failed', tenantId, executorId: rec.id, error: String(e) }), false));
      if (run !== undefined) {
        if (run.timer !== undefined) clearTimeout(run.timer);
        if (run.kernelSessionId !== null) {
          await run.driver.cancel(run.kernelSessionId).catch(() => undefined);
          await run.driver.closeSession(run.kernelSessionId).catch(() => undefined);
          this.byKernel.delete(`${run.instanceId}\u0000${run.kernelSessionId}`);
        }
        await this.d.pool.release(tenantId, run.instanceId).catch(() => undefined);
        await this.d.pool.removeExecutorWork(run.host, tenantId, rec.id).catch((e: unknown) => this.log({ level: 'warn', event: 'executor.work-remove-failed', tenantId, executorId: rec.id, error: String(e) }));
        run.output = [];
        this.running.delete(rec.id);
      }
      if (!sealed) await this.d.dataPlane.dropLedger(tenantId, rec.id).catch(() => this.log({ level: 'warn', event: 'executor.ledger-drop-failed', tenantId, executorId: rec.id }));
      if (!moved) return;
      await this.d.events.append(tenantId, rec.parentSessionId, 'executor.ended', { executorId: rec.id, number: rec.number, status, reason: end.reason, ...(rec.l3Served === undefined ? {} : { l3Served: rec.l3Served }), ...(end.mode === undefined ? {} : { mode: end.mode }), ...(end.replaced === undefined ? {} : { replaced: end.replaced }) }).catch(() => undefined);
      if (deliver !== null) await this.deliver(rec, deliver, mode);
    })();
    if (run !== undefined) run.finishing = work;
    return work;
  }

  /** AC9 delivery: retried every 5 s while the queue is full, until the deadline; never once the parent is gone. */
  private async deliver(rec: ExecutorRecord, text: string, mode?: ReturnMode): Promise<void> {
    for (;;) {
      const ok = await this.d.parents.deliver(rec.tenantId, rec.parentSessionId, text, { executorId: rec.id, ...(mode === undefined ? {} : { mode }) }).catch(() => false);
      if (ok) return;
      const parent = await this.d.sessions.get(rec.tenantId, rec.parentSessionId).catch(() => undefined);
      if (parent?.status !== 'active' || this.clock.now().getTime() + EXECUTOR_RUN_LIMITS.deliveryRetryMs > rec.deadlineAt.getTime()) return;
      await new Promise((r) => setTimeout(r, EXECUTOR_RUN_LIMITS.deliveryRetryMs).unref?.());
    }
  }

  /** AC11: structure only into the parent's stream; content stays in memory (bounded, AC3). */
  private async onKernelEvent(instanceId: string, event: HarnessEvent): Promise<void> {
    if (event.sessionId === '*') return;
    const id = this.byKernel.get(`${instanceId}\u0000${event.sessionId}`);
    const run = id === undefined ? undefined : this.running.get(id);
    if (run === undefined) return;
    const { tenantId, parentSessionId } = run.rec;
    const step = (payload: Record<string, unknown>) => void this.d.events.append(tenantId, parentSessionId, 'executor.step', { executorId: run.rec.id, ...payload }).catch(() => undefined);
    switch (event.type) {
      case 'message.delta': {
        run.outputBytes += Buffer.byteLength(event.text, 'utf8');
        if (run.outputBytes > EXECUTOR_RUN_LIMITS.outputBytes) {
          if (!run.overflow) {
            run.overflow = true;
            run.output = [];
            void run.driver.cancel(event.sessionId).catch(() => undefined);
          }
          return;
        }
        run.output.push(event.text);
        return;
      }
      case 'tool.call': {
        const raw = event.toolName ?? event.title;
        const name = raw.replace(/^mcp__guling__/, '');
        run.steps.set(event.toolCallId, event.status);
        return step({ kind: 'tool', toolCallId: event.toolCallId.slice(0, 128), tool: BUS_TOOL.test(name) ? name : '<other>', status: event.status });
      }
      case 'tool.update': {
        if (event.status === undefined || run.steps.get(event.toolCallId) === event.status) return;
        run.steps.set(event.toolCallId, event.status);
        return step({ kind: 'tool', toolCallId: event.toolCallId.slice(0, 128), status: event.status });
      }
      case 'permission.requested':
        await auditOrAlert(this.d.audit, { type: 'kernel.permission-rejected', tenantId, actor: 'system', target: run.rec.childSessionId, after: { decision: event.decision, executorId: run.rec.id } }, this.log);
        return step({ kind: 'permission' });
      case 'kernel.unknown':
        return step({ kind: 'unknown', unknownKind: String(event.kind).slice(0, 64) });
      default:
        return;
    }
  }

  /** The parent of a child session (postSessionEvent rewrites a child's PEP decision to it, AC11). */
  async parentOf(tenantId: string, childSessionId: string): Promise<{ parentSessionId: string; executorId: string } | undefined> {
    const r = await this.d.store.byChild(tenantId, childSessionId);
    return r === undefined ? undefined : { parentSessionId: r.parentSessionId, executorId: r.id };
  }

  /** AC10 deadline: cancel, then `expired`. */
  async expire(tenantId: string, id: string): Promise<void> {
    const rec = this.running.get(id)?.rec ?? (await this.d.store.get(tenantId, id));
    if (rec === undefined || (rec.status !== 'starting' && rec.status !== 'running')) return;
    await this.finish(rec, 'expired', { reason: 'deadline' }, EXECUTOR_DELIVERY.expired(rec.number));
  }

  /** AC10: the parent ended (closed, expired, interrupted, grant ended, member deactivated) or the user pressed stop. */
  async endForParent(tenantId: string, parentSessionId: string, reason: 'parent-ended' | 'user-cancel'): Promise<void> {
    for (const rec of await this.d.store.running(tenantId, { parentSessionId }).catch(() => [])) await this.finish(this.running.get(rec.id)?.rec ?? rec, 'cancelled', { reason }, null);
  }

  /** AC6: a catalog entry of the model changed or was removed. */
  async modelChanged(tenantId: string, model: string): Promise<void> {
    for (const rec of await this.d.store.running(tenantId, { model })) await this.finish(this.running.get(rec.id)?.rec ?? rec, 'cancelled', { reason: 'route-changed' }, EXECUTOR_DELIVERY.routeChanged(rec.number));
  }

  /** AC6: the space's modelRoute changed (the orchestrator affects the mode, the executor model the level). */
  async spaceRouteChanged(tenantId: string, spaceId: string): Promise<void> {
    for (const rec of await this.d.store.running(tenantId, { spaceId })) await this.finish(this.running.get(rec.id)?.rec ?? rec, 'cancelled', { reason: 'route-changed' }, EXECUTOR_DELIVERY.routeChanged(rec.number));
  }

  /** AC10: the executor-pool instance crashed — executors never resume. */
  private async instanceFailed(tenantId: string, instanceId: string): Promise<void> {
    for (const run of [...this.running.values()].filter((r) => r.instanceId === instanceId && r.rec.tenantId === tenantId)) {
      run.kernelSessionId = null;
      await this.finish(run.rec, 'interrupted', { reason: 'instance-crashed' }, EXECUTOR_DELIVERY.crashed(run.rec.number));
    }
  }

  /** AC10: at server start every unfinished executor is interrupted (its kernel session died with the old process). */
  async startup(limit = 1000): Promise<number> {
    let n = 0;
    for (const { tenantId, id } of await this.d.store.unfinished(limit)) {
      const rec = await this.d.store.get(tenantId, id).catch(() => undefined);
      if (rec === undefined) continue;
      await this.finish(rec, 'interrupted', { reason: 'server-restart' }, EXECUTOR_DELIVERY.crashed(rec.number));
      n++;
    }
    return n;
  }

  /** Every 60 s (with the session sweep): past-deadline executors; every 10 minutes the working-directory purge (AC31). */
  async sweep(): Promise<void> {
    for (const { tenantId, id } of await this.d.store.toExpire(200)) await this.expire(tenantId, id).catch((e: unknown) => this.log({ level: 'alert', event: 'executor.sweep-failed', tenantId, executorId: id, error: String(e) }));
  }

  /** AC31: keep only the unfinished executors' directories on every executor host (server unreachable → no call at all). */
  async purgeWork(): Promise<number> {
    const keep = (await this.d.store.unfinished(10_000)).map((r) => ({ tenantId: r.tenantId, executorId: r.id }));
    return this.d.pool.purgeExecutorWork(keep);
  }

  startSweeper(intervalMs = 60_000, purgeEvery = 10): void {
    let tick = 0;
    this.sweeper ??= setInterval(() => {
      void this.sweep().catch((e: unknown) => this.log({ level: 'alert', event: 'executor.sweep-failed', error: String(e) }));
      if (tick++ % purgeEvery === 0) void this.purgeWork().catch((e: unknown) => this.log({ level: 'warn', event: 'executor.work-purge-failed', error: String(e) }));
    }, intervalMs);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper !== undefined) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}
