// Executor service (spec 024 batch A, ADR-0012 / ADR-0029 / ADR-0044): the server side of executors. An executor runs in
// the executor pool only (coordinator decision 5), on a one-shot working directory whose AGENTS.md holds fixed text; its
// `task` is the session's first user message (AC29). Its content (model output, tool arguments and results) is never
// stored: the parent's event stream gets structure only (AC11), the sealed result arrives as a new parent turn (AC23).
import { executorModelRouting, type HarnessEvent, type KernelAdapter, type KernelDriver, type KernelProfile, type ToolMount } from '@guling/kernel-port';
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
import { DATA_TOOL_INTERNAL, executorDataMountsOf, mountUrlOf, type DataMount } from './data-plugins/mounts.ts';

/** AC23 (review H1): delegations per human turn (that turn and the executor turns it causes together). */
export const MAX_DELEGATIONS_PER_HUMAN_TURN = 4;

/** AC31: the cap of `ops_executors_unfinished` (migration 0039) — a list this long is treated as possibly cut short. */
export const EXECUTOR_UNFINISHED_READ_CAP = 1000;
/** AC31 (security review L8, 4.10a re-review 4): directories modified within this age before the purge request are kept. */
export const EXECUTOR_WORK_KEEP_NEWER_THAN_MS = 60_000;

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
  // Security review L1: the marker itself never appears here (described by its code points), so AGENTS.md can never be
  // the source of a marker in any request.
  structured: '看到工具结果中用 L3 括号（U+27E6 与 U+27E7 两个白方括号）标出的数据后，最终只输出 {"rows":[…]} 形式的 JSON：键用工具结果中的字段名，值原样取自工具结果，不写任何其他文字。',
} as const;

/** The executor's only tool mount (the data plane's tool bus); model-facing names come from the adapter (kernel review M1). */
export const EXECUTOR_MOUNT = 'guling';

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
  /** Undefined when the id (or another unique key) already exists — the caller answers idempotently (security review L3). */
  insert(r: Omit<ExecutorRecord, 'status' | 'deadlineAt' | 'l3Served'>): Promise<{ deadlineAt: Date } | undefined>;
  /** Conditional update; false when the status is not in `from`. */
  setStatus(tenantId: string, id: string, from: readonly ExecutorStatus[], to: ExecutorStatus, end?: ExecutorEnd): Promise<boolean>;
  running(tenantId: string, by: { parentSessionId: string } | { model: string } | { spaceId: string }): Promise<ExecutorRecord[]>;
  /** Security review M3: the parent received a mode-B result (`sessions.l3_wrapped_at`, set once). */
  markParentWrapped(tenantId: string, parentSessionId: string): Promise<void>;
  /** Live (starting / active) root sessions that received a mode-B result, optionally of one space. */
  wrappedParents(tenantId: string, spaceId?: string): Promise<string[]>;
  /** 4.10a re-review 2: live wrapped root sessions of every tenant (security definer, ids only; startup and periodic sweep). */
  wrappedAll(limit: number): Promise<{ tenantId: string; id: string }[]>;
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
  /**
   * Spec 024 AC26: the sessions' data mounts (`session_data_mounts`): the parent's are read, the executor's (parent ∩
   * delegated tools) recorded with its session. Absent: executors have the guling mount only.
   */
  dataMounts?: {
    recorded(tenantId: string, sessionId: string): Promise<DataMount[]>;
    record(tenantId: string, sessionId: string, mounts: readonly DataMount[], kernelVersion: string): Promise<void>;
  };
}

/** The session layer's view of the parent (implemented by SessionService). */
export interface ExecutorParentPort {
  /** The parent's current turn (id and source), undefined outside a turn. */
  turnOf(sessionId: string): { id: string; origin: 'human' | 'executor' } | undefined;
  recovering(tenantId: string, sessionId: string): Promise<boolean>;
  /** Queues the result as a new parent turn (`origin: executor`); false when the parent is not active or the queue is full. */
  deliver(tenantId: string, sessionId: string, text: string, extra: { executorId: string; mode?: ReturnMode }): Promise<boolean>;
  /** Security review M3: ends the parent (system close `l3-route-locked`). */
  closeForRouteLock(tenantId: string, sessionId: string): Promise<void>;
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
  /** Kernel tool-call ids outside the allowed shape → their local stand-ins (L9). */
  callIds: Map<string, string>;
  /** The bus tool a model-facing name names (the adapter's own mounted name), or undefined. */
  busTool: (name: string) => string | undefined;
  timer?: NodeJS.Timeout;
  finishing?: Promise<void>;
}

const BUS_TOOL = /^[a-z][a-z0-9_-]{0,95}$/;
/** Security review L9: a kernel tool-call id reaches the parent's stream only in this shape; anything else is renumbered. */
const CALL_ID = /^[A-Za-z0-9._:-]{1,128}$/;
function callIdOf(run: Running, id: string, create: boolean): string | undefined {
  if (CALL_ID.test(id)) return id;
  const known = run.callIds.get(id);
  if (known !== undefined || !create || run.steps.size >= 1000) return known;
  const local = `x-${run.callIds.size + 1}`;
  run.callIds.set(id, local);
  return local;
}

const DATA_TOOL = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * Kernel review M1: the adapter decides how a mounted tool is named; never parse kernel-style names here. Spec 024 AC26:
 * a data mount's tool is reported by its internal name `dp.<mount id>.<tool>`.
 */
function busToolOf(adapter: Pick<KernelAdapter, 'mountedToolName'>, data: readonly DataMount[] = []): (name: string) => string | undefined {
  const named = (mount: string, re: RegExp, name: string): string | undefined => {
    const prefix = adapter.mountedToolName(mount, '');
    if (!name.startsWith(prefix)) return undefined;
    const tool = name.slice(prefix.length);
    return re.test(tool) && adapter.mountedToolName(mount, tool) === name ? tool : undefined;
  };
  return (name) => {
    const own = named(EXECUTOR_MOUNT, BUS_TOOL, name);
    if (own !== undefined) return own;
    for (const m of data) {
      const tool = named(m.server, DATA_TOOL, name);
      if (tool !== undefined) return `dp.${m.mountId}.${tool}`;
    }
    return undefined;
  };
}

type Counts = Awaited<ReturnType<ExecutorStore['lockAndCount']>>;
/** AC3 / AC23 limits over one count (the cheap pre-check before the pool slot and the locked check use the same rule). */
function limitProblem(c: Counts): DomainError | undefined {
  if (c.inTurn >= MAX_DELEGATIONS_PER_HUMAN_TURN) return new DomainError('rate-limited', '本回合委派次数已达上限', { publicCode: 'executor-delegation-limit' });
  if (c.runningParent >= EXECUTOR_RUN_LIMITS.runningPerParent || c.runningMember >= EXECUTOR_RUN_LIMITS.runningPerMember || c.totalParent >= EXECUTOR_RUN_LIMITS.totalPerParent) return new DomainError('rate-limited', '同时运行的执行者过多，请稍后再试', { publicCode: 'executor-limit' });
  return undefined;
}
/** Thrown inside the creation transaction when the id already exists (rolls the child session back). */
class IdTaken extends Error {}
const fail = (code: ConstructorParameters<typeof DomainError>[0], message: string, publicCode: string) => new DomainError(code, message, { publicCode });

/** Delivered texts (AC10). */
const prefix = (n: number) => `[古灵执行者 #${n}]`;
export const EXECUTOR_DELIVERY = {
  result: (n: number, text: string) => `${prefix(n)} 结果：${text}`,
  empty: (n: number) => `${prefix(n)} 结果：执行者 #${n} 没有返回内容`,
  refused: (n: number, reason: string) => `${prefix(n)} 未能返回结果：${reason}`,
  expired: (n: number) => `${prefix(n)} 已超时`,
  routeChanged: (n: number) => `${prefix(n)} 执行者因模型路由变化已停止`,
  notDeliverable: (n: number) => `${prefix(n)} 未能返回结果：结果暂时无法安全交付`,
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
    const existingAnswer = async () => {
      const existing = await this.d.store.get(tenantId, input.executorId);
      if (existing === undefined) return undefined;
      if (existing.parentSessionId !== parent.id) throw fail('conflict', '执行者编号冲突', 'executor-id-conflict');
      return { executorId: existing.id, number: existing.number, status: 'delegated' as const };
    };
    const existing = await existingAnswer();
    if (existing !== undefined) return existing;
    // AC22: authoring and trial parents never delegate (no same-instance exception for any class).
    if (parent.instanceClass !== 'personal' && parent.instanceClass !== 'space') return this.refuseAudited(parent, input.executorId, fail('conflict', '当前会话不提供执行者', 'executor-unsupported-instance'));
    const turn = this.d.parents.turnOf(parent.id);
    if (turn?.origin === 'executor') return this.refuseAudited(parent, input.executorId, fail('forbidden', '执行者回合中不能再委派或发起需要审批的操作', 'executor-turn-restricted'));
    // Security review L4: outside a known turn of this server (e.g. after a restart) nothing is delegated.
    if (turn === undefined) return this.refuseAudited(parent, input.executorId, executorUnavailable());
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
    // AC26: the parent's data mounts now (a data tool is named `dp.<mount id>.<tool>`; allowed for every role, spec 044).
    const parentMounts = this.d.env.dataMounts === undefined ? [] : await this.d.env.dataMounts.recorded(tenantId, parent.id);
    if (tools !== null) {
      const allowed = new Set(roles.flatMap((r) => config.toolAllowlist[r] ?? []));
      const mountIds = new Set(parentMounts.map((m) => m.mountId));
      const listed = (t: string) => allowed.has(t) || mountIds.has(DATA_TOOL_INTERNAL.exec(t)?.[1] ?? '');
      const usable = tools.filter((t) => listed(t) && (parent.presetTools == null || parent.presetTools.includes(t)));
      const unknownData = tools.some((t) => t.startsWith('dp.') && !mountIds.has(DATA_TOOL_INTERNAL.exec(t)?.[1] ?? ''));
      if (tools.length === 0 || tools.length > 20 || usable.length === 0 || unknownData) throw fail('invalid', '委派的工具都不可用', 'executor-tools-invalid');
    }
    const dataMounts = executorDataMountsOf(parentMounts, tools);
    const busTool = busToolOf(binding.adapter, dataMounts);
    const catalog = await this.d.env.catalog(tenantId);
    const inDomain = classifyModelDomain(model, catalog.get(model), this.d.env.backends) === 'in-domain';
    const route = { ...(parent.presetRoutes?.orchestrator ?? config.modelRoute.orchestrator) === undefined ? {} : { orchestrator: parent.presetRoutes?.orchestrator ?? config.modelRoute.orchestrator }, executor: model };
    const parentRouteInDomain = routeInDomain(route, catalog, this.d.env.backends);
    const profile = await this.d.env.executorProfile(tenantId, parent.spaceId, model);

    const humanTurnId = turn.origin === 'human' ? turn.id : null;
    // Security review L5: a cheap pre-check of the limits before taking a pool slot (re-checked under the lock below).
    const early = limitProblem(await this.d.store.lockAndCount(tenantId, parent.memberId, parent.id, humanTurnId));
    if (early !== undefined) throw early;
    // Pool slot first (AC21: 503 without room, never another class), then the rows under the member lock.
    const slot = await this.d.pool.acquireExecutor({ tenantId, spaceId: parent.spaceId, kernelVersion, profile, model });
    const childId = crypto.randomUUID();
    let rec: ExecutorRecord | undefined;
    let kernelSessionId: string | null = null;
    // Security review L3: only a directory this call created is removed (another call's directory with the same id stays).
    let prepared = false;
    const cleanup = async () => {
      if (kernelSessionId !== null) await slot.driver.closeSession(kernelSessionId).catch(() => undefined);
      if (rec !== undefined) {
        await this.d.credentials.revokeSession(tenantId, childId).catch((e: unknown) => this.log({ level: 'alert', event: 'credential.revoke-failed', tenantId, sessionId: childId, error: String(e) }));
        await this.d.store.setStatus(tenantId, rec.id, LIVE, 'failed', { reason: 'start-failed' }).catch(() => undefined);
        await this.d.sessions.setStatus(tenantId, childId, 'closed').catch(() => undefined);
      }
      if (prepared) await this.d.pool.removeExecutorWork(slot.host, tenantId, input.executorId).catch(() => undefined);
      await this.d.pool.release(tenantId, slot.instanceId);
    };
    try {
      rec = await this.tx.inTenant(tenantId, async () => {
        const c = await this.d.store.lockAndCount(tenantId, parent.memberId, parent.id, humanTurnId);
        const problem = limitProblem(c);
        if (problem !== undefined) throw problem;
        await this.d.sessions.insert({ id: childId, tenantId, spaceId: parent.spaceId, memberId: parent.memberId, instanceId: slot.instanceId, purpose: parent.purpose as Purpose, preset: null, parentSessionId: parent.id, expiresAt: new Date(this.clock.now().getTime() + EXECUTOR_RUN_LIMITS.deadlineMs) });
        const row = { id: input.executorId, tenantId, parentSessionId: parent.id, childSessionId: childId, number: c.nextNumber, memberId: parent.memberId, spaceId: parent.spaceId, routing, model, inDomainAtStart: inDomain, parentRouteInDomainAtStart: parentRouteInDomain, tools, humanTurnId };
        const inserted = await this.d.store.insert(row);
        if (inserted === undefined) throw new IdTaken();
        // AC26: the executor's data mounts are its own rows (auth_data_mount re-judges each against the parent's current one).
        if (dataMounts.length > 0) await this.d.env.dataMounts!.record(tenantId, childId, dataMounts, kernelVersion);
        return { ...row, status: 'starting' as const, deadlineAt: inserted.deadlineAt };
      });
      const r = rec;
      const credential = await this.d.credentials.issue({ tenantId, memberId: parent.memberId, spaceId: parent.spaceId, sessionId: childId, instanceId: slot.instanceId, parentSessionId: parent.id }, { expiresAt: r.deadlineAt });
      // AC29: fixed AGENTS.md (the personal parent only ever gets mode C, so its executor is told to answer structured).
      const workingDirectory = await this.d.pool.prepareExecutorWork(slot.instanceId, tenantId, r.id, { instructions: executorInstructions(parentRouteInDomain, parent.instanceClass === 'personal'), rootMarker: this.d.env.instructionRootMarker });
      prepared = true;
      const headers = { [this.d.env.credentialHeader]: credential };
      const mounts: ToolMount[] = [
        { name: EXECUTOR_MOUNT, url: `${this.d.env.toolBusUrl.replace(/\/+$/, '')}/i/${slot.instanceId}`, headers },
        // AC26 / AC32: the data mounts beside `guling` (the data gateway on the production listener; same credential).
        ...dataMounts.map((m) => ({ name: m.server, url: mountUrlOf(this.d.env.toolBusUrl, slot.instanceId, m.mountId), headers })),
      ];
      kernelSessionId = (await slot.driver.openSession({ workingDirectory, toolMounts: mounts, ...(routing === 'per-session' ? { model } : {}) })).sessionId;
      const ksid = kernelSessionId;
      // Activation and its audit commit together: no audit, no executor (AC2).
      await this.tx.inTenant(tenantId, async () => {
        if (!(await this.d.sessions.activate(tenantId, childId, ksid))) throw executorUnavailable();
        if (!(await this.d.store.setStatus(tenantId, r.id, ['starting'], 'running'))) throw executorUnavailable();
        await this.d.audit.record({ type: 'executor.started', tenantId, actor: parent.memberId, target: childId, after: { parentSessionId: parent.id, executorId: r.id, number: r.number, model, inDomain, routing, toolsRequested: tools ?? [], deadlineAt: r.deadlineAt.toISOString() } });
      });
      r.status = 'running';
      const run: Running = { rec: r, instanceId: slot.instanceId, host: slot.host, kernelSessionId: ksid, driver: slot.driver, output: [], outputBytes: 0, overflow: false, steps: new Map(), callIds: new Map(), busTool };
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
      if (error instanceof IdTaken) {
        // Security review L3: a concurrent call with the same id won the insert — the same answer as the idempotent path.
        rec = undefined;
        await cleanup();
        const answer = await existingAnswer();
        if (answer !== undefined) return answer;
        throw executorUnavailable();
      }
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
      // Security review M3: a mode-B result is recorded on the parent first; the parent is ended instead of receiving it
      // when the record fails or its route is (now) not all in the domain.
      let text = deliver;
      let textMode = mode;
      if (text !== null && mode === 'B' && !(await this.lockForWrapped(rec))) {
        text = (await this.parentLive(rec)) ? EXECUTOR_DELIVERY.notDeliverable(rec.number) : null;
        textMode = undefined;
      }
      await this.d.events.append(tenantId, rec.parentSessionId, 'executor.ended', { executorId: rec.id, number: rec.number, status, reason: end.reason, ...(rec.l3Served === undefined ? {} : { l3Served: rec.l3Served }), ...(end.mode === undefined ? {} : { mode: end.mode }), ...(end.replaced === undefined ? {} : { replaced: end.replaced }) }).catch(() => undefined);
      if (text !== null) await this.deliver(rec, text, textMode);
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
        const callId = callIdOf(run, event.toolCallId, true);
        if (callId === undefined || (!run.steps.has(callId) && run.steps.size >= 1000)) return; // bounded (AC3)
        run.steps.set(callId, event.status);
        return step({ kind: 'tool', toolCallId: callId, tool: run.busTool(event.toolName ?? event.title) ?? '<other>', status: event.status });
      }
      case 'tool.update': {
        const callId = callIdOf(run, event.toolCallId, false);
        if (callId === undefined || event.status === undefined || !run.steps.has(callId) || run.steps.get(callId) === event.status) return;
        run.steps.set(callId, event.status);
        return step({ kind: 'tool', toolCallId: callId, status: event.status });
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

  /**
   * AC6: a catalog entry of the model changed or was removed. The route lock over every wrapped parent (M3) runs first
   * (4.10a re-review 2), then the executors of the model are cancelled; a lock failure is rethrown afterwards.
   */
  async modelChanged(tenantId: string, model: string): Promise<void> {
    const locked = await this.routeLock(tenantId).then(() => undefined, (e: unknown) => e);
    for (const rec of await this.d.store.running(tenantId, { model })) await this.finish(this.running.get(rec.id)?.rec ?? rec, 'cancelled', { reason: 'route-changed' }, EXECUTOR_DELIVERY.routeChanged(rec.number));
    if (locked !== undefined) throw locked;
  }

  /** AC6: the space's modelRoute changed (the orchestrator affects the mode, the executor model the level); route lock first (M3). */
  async spaceRouteChanged(tenantId: string, spaceId: string): Promise<void> {
    const locked = await this.routeLock(tenantId, spaceId).then(() => undefined, (e: unknown) => e);
    for (const rec of await this.d.store.running(tenantId, { spaceId })) await this.finish(this.running.get(rec.id)?.rec ?? rec, 'cancelled', { reason: 'route-changed' }, EXECUTOR_DELIVERY.routeChanged(rec.number));
    if (locked !== undefined) throw locked;
  }

  /**
   * Security review M3 ("路由锁"): a parent that received a mode-B result (its history now holds marked L3 values) is
   * ended as soon as any model of its route is not in the domain — independent of the kernel's compaction and of the
   * gateway's `l3-marker` rule. A failed judgement ends it too (constitution 4).
   */
  async routeLock(tenantId: string, spaceId?: string): Promise<number> {
    return this.lockAll((await this.d.store.wrappedParents(tenantId, spaceId)).map((id) => ({ tenantId, id })));
  }

  /** 4.10a re-review 2: the same lock over every tenant's wrapped live parents (server start and every sweep). */
  async routeLockSweep(limit = 1000): Promise<number> {
    return this.lockAll(await this.d.store.wrappedAll(limit));
  }

  /** Judges each parent and ends those whose route is not all in the domain; failures are collected and thrown at the end. */
  private async lockAll(ids: readonly { tenantId: string; id: string }[]): Promise<number> {
    let ended = 0;
    let failed = 0;
    for (const { tenantId, id } of ids) {
      try {
        let parent: SessionRecord | undefined;
        let judged = true;
        try {
          parent = await this.d.sessions.get(tenantId, id);
        } catch {
          judged = false; // unreadable: a judgement error ends it (constitution 4)
        }
        if (judged && (parent === undefined || (parent.status !== 'active' && parent.status !== 'starting'))) continue;
        if (judged && (await this.parentRouteInDomain(parent!))) continue;
        await this.lockParent(tenantId, id);
        ended++;
      } catch (e) {
        failed++;
        this.log({ level: 'alert', event: 'executor.route-lock-failed', tenantId, sessionId: id, error: String(e) });
      }
    }
    if (failed > 0) throw new Error(`route lock failed for ${failed} session(s)`);
    return ended;
  }

  /** `[orchestrator ?? 'guling-default', executor?]` of the parent (preset routes first) all in the domain; errors: false. */
  private async parentRouteInDomain(parent: SessionRecord): Promise<boolean> {
    try {
      const config = await this.d.env.spaceConfig(parent.tenantId, parent.spaceId);
      if (config === undefined) return false;
      const orchestrator = parent.presetRoutes?.orchestrator ?? config.modelRoute.orchestrator ?? 'guling-default';
      const executor = parent.presetRoutes?.executor ?? config.modelRoute.executor;
      const catalog = await this.d.env.catalog(parent.tenantId);
      return [orchestrator, ...(executor === undefined ? [] : [executor])].every((m) => classifyModelDomain(m, catalog.get(m), this.d.env.backends) === 'in-domain');
    } catch {
      return false;
    }
  }

  /**
   * Ends the parent first (4.10a re-review 2), then verifies it is no longer live — anything else throws (never silently
   * open); its executors are cancelled afterwards.
   */
  private async lockParent(tenantId: string, id: string): Promise<void> {
    this.log({ level: 'warn', event: 'executor.route-locked', tenantId, sessionId: id });
    await this.d.parents.closeForRouteLock(tenantId, id);
    const after = await this.d.sessions.get(tenantId, id);
    if (after !== undefined && (after.status === 'active' || after.status === 'starting')) throw new Error('route lock: the session is still live');
    await this.endForParent(tenantId, id, 'parent-ended').catch(() => undefined);
  }

  /** Before a mode-B delivery: record it on the parent, then re-check the route (closes the race with a route change). */
  private async lockForWrapped(rec: ExecutorRecord): Promise<boolean> {
    try {
      await this.d.store.markParentWrapped(rec.tenantId, rec.parentSessionId);
    } catch (e) {
      this.log({ level: 'alert', event: 'executor.wrap-mark-failed', tenantId: rec.tenantId, executorId: rec.id, error: String(e) });
      return false;
    }
    const parent = await this.d.sessions.get(rec.tenantId, rec.parentSessionId).catch(() => undefined);
    if (parent === undefined) return false;
    if (await this.parentRouteInDomain(parent)) return true;
    await this.lockParent(parent.tenantId, parent.id).catch((e: unknown) => this.log({ level: 'alert', event: 'executor.route-lock-failed', tenantId: parent.tenantId, sessionId: parent.id, error: String(e) }));
    return false;
  }

  private async parentLive(rec: ExecutorRecord): Promise<boolean> {
    const parent = await this.d.sessions.get(rec.tenantId, rec.parentSessionId).catch(() => undefined);
    return parent?.status === 'active';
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
    // 4.10a re-review 2: a route may have changed while no change hook ran (server down): sweep the wrapped parents first.
    await this.routeLockSweep().catch((e: unknown) => this.log({ level: 'alert', event: 'executor.route-lock-sweep-failed', error: String(e) }));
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
    await this.routeLockSweep().catch((e: unknown) => this.log({ level: 'alert', event: 'executor.route-lock-sweep-failed', error: String(e) }));
    for (const { tenantId, id } of await this.d.store.toExpire(200)) await this.expire(tenantId, id).catch((e: unknown) => this.log({ level: 'alert', event: 'executor.sweep-failed', tenantId, executorId: id, error: String(e) }));
  }

  /** AC31: keep only the unfinished executors' directories on every executor host (server unreachable → no call at all). */
  async purgeWork(): Promise<number> {
    // Security review L8: directories modified within a minute before the list was read are left to the next run.
    // 4.10a re-review 4: an age only — each executor host computes the cutoff from its own clock.
    const keep = (await this.d.store.unfinished(EXECUTOR_UNFINISHED_READ_CAP)).map((r) => ({ tenantId: r.tenantId, executorId: r.id }));
    // A list as long as the read cap may be cut short: purging would remove a live executor's directory (fail closed).
    if (keep.length >= EXECUTOR_UNFINISHED_READ_CAP) {
      this.log({ level: 'alert', event: 'executor.work-purge-skipped', count: keep.length });
      return 0;
    }
    return this.d.pool.purgeExecutorWork(keep, EXECUTOR_WORK_KEEP_NEWER_THAN_MS);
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
