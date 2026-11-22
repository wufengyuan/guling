// Human in the loop (spec 004, ADR-0013): questions become to-dos; answers return to the session as messages.
import type { Principal } from './authz.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { CredentialContext } from './credentials.ts';
import { DomainError } from './errors.ts';
import { RECOVERY_DEADLINE_MS, type SessionService } from './sessions.ts';
import type { ToolWriteStore, ToolWriteSweepSource, WriteExecutor } from './tool-bus.ts';
import { auditOrAlert, directTransactor, type AuditSink, type Transactor } from './audit.ts';
import type { TenancyService } from './tenancy.ts';
import { normalizeForRules, sensitiveFindings } from './workspace.ts';

export type ApprovalKind = 'question' | 'write' | 'kernel-permission';
export type ApprovalStatus = 'pending' | 'answered' | 'approved' | 'rejected' | 'expired' | 'cancelled';
export const APPROVAL_STATUSES: readonly ApprovalStatus[] = ['pending', 'answered', 'approved', 'rejected', 'expired', 'cancelled'];

export interface ApprovalRecord {
  id: string;
  tenantId: string;
  sessionId: string;
  spaceId: string;
  memberId: string;
  kind: ApprovalKind;
  title: string;
  question: string;
  options: string[];
  status: ApprovalStatus;
  answer: string | null;
  decidedBy: string | null;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  /** Spec 036 AC11: the agent (preset) of the originating session, joined at read; null for default sessions. */
  agent?: { title: string; revision: number | null; trial: boolean } | null;
  /** Spec 040 AC10 (`kernel-permission` only): the correlated tool call and the SHA-256 of its frozen input. */
  kernelToolCallId?: string | null;
  /** Column `kernel_input_sha256` (name kept): since spec 021 T024 the tenant HMAC of the frozen input's digest, never the digest. */
  kernelInputSha256?: Buffer | null;
}

export type NewApproval = Omit<ApprovalRecord, 'status' | 'answer' | 'decidedBy' | 'createdAt' | 'decidedAt' | 'agent'>;

export interface ApprovalStore {
  /**
   * Atomic (serialised per session): inserts only while the session is starting/active and has fewer than
   * `maxPending` pending approvals.
   */
  insert(a: NewApproval, maxPending: number): Promise<ApprovalRecord | 'limit' | 'session-ended'>;
  get(tenantId: string, id: string): Promise<ApprovalRecord | undefined>;
  listByMember(tenantId: string, memberId: string, status: ApprovalStatus, limit: number): Promise<ApprovalRecord[]>;
  /**
   * pending → status; undefined when the approval was no longer pending. With `beforeDeadline`, also only while
   * not expired (user decisions: a timed-out approval is a rejection, AC4).
   */
  resolve(tenantId: string, id: string, status: ApprovalStatus, decidedBy: string | null, answer: string | null, beforeDeadline?: boolean): Promise<ApprovalRecord | undefined>;
  /** Marks every pending approval of the session cancelled and returns them. */
  cancelForSession(tenantId: string, sessionId: string): Promise<ApprovalRecord[]>;
}

/** Cross-tenant list of pending approvals past their deadline. */
export interface ApprovalSweepSource {
  toExpire(limit: number): Promise<{ tenantId: string; id: string }[]>;
}

export interface ApprovalConfig {
  /** Seconds until a pending approval expires, per kind. */
  timeoutSeconds: Record<ApprovalKind, number>;
  maxPendingPerSession?: number;
}

export const DEFAULT_APPROVAL_TIMEOUTS: Record<ApprovalKind, number> = { question: 1800, write: 86400, 'kernel-permission': 600 };
export const MAX_PENDING_PER_SESSION = 20;
const LIST_LIMIT = 200;
const MAX_TEXT = 2000;

const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8);
/** Words that ask for personal data; matched on the normalised text (spec 006 AC9). */
const REQUEST_WORDS = /身份证|证件号|手机号|电话号码|病历号|住院号|住址|密码|验证码|银行卡/;

/**
 * Heuristic hint for the workbench (spec 006 AC9, spec 004 security review I1): the question contains personal
 * data or asks for it. Shown as a warning on the to-do card; never blocks anything.
 */
export function sensitiveHintOf(question: string, options: readonly string[] = []): boolean {
  const text = [question, ...options].join('\n');
  return sensitiveFindings(text).length > 0 || REQUEST_WORDS.test(normalizeForRules(text));
}

const titleOf = (question: string) => (sensitiveFindings(question).length > 0 ? '待回答的问题' : question.slice(0, 40));

export class ApprovalService {
  private readonly store: ApprovalStore;
  private readonly sweepSource: ApprovalSweepSource | undefined;
  private readonly sessions: SessionService;
  private readonly tenancy: TenancyService;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly clock: Clock;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly config: ApprovalConfig;
  private readonly writes: ToolWriteStore | undefined;
  private readonly writeSweepSource: ToolWriteSweepSource | undefined;
  private readonly executor: WriteExecutor | undefined;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private readonly kernelPermissions: { decide(record: ApprovalRecord, memberId: string, action: string): Promise<ApprovalRecord> } | undefined;

  constructor(deps: {
    store: ApprovalStore;
    sessions: SessionService;
    tenancy: TenancyService;
    audit: AuditSink;
    tx?: Transactor;
    sweepSource?: ApprovalSweepSource;
    clock?: Clock;
    log?: (event: Record<string, unknown>) => void;
    config?: Partial<ApprovalConfig>;
    /** Tool-bus writes (spec 010): parameters, execution through the data plane, stale-write sweep. */
    writes?: ToolWriteStore;
    writeSweepSource?: ToolWriteSweepSource;
    executor?: WriteExecutor;
    /** Spec 040 AC10: decisions on `kernel-permission` to-dos (KernelPermissionService.decide). */
    kernelPermissions?: { decide(record: ApprovalRecord, memberId: string, action: string): Promise<ApprovalRecord> };
  }) {
    this.kernelPermissions = deps.kernelPermissions;
    this.writes = deps.writes;
    this.writeSweepSource = deps.writeSweepSource;
    this.executor = deps.executor;
    this.store = deps.store;
    this.sweepSource = deps.sweepSource;
    this.sessions = deps.sessions;
    this.tenancy = deps.tenancy;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => undefined);
    this.config = { timeoutSeconds: { ...DEFAULT_APPROVAL_TIMEOUTS, ...deps.config?.timeoutSeconds }, maxPendingPerSession: deps.config?.maxPendingPerSession ?? MAX_PENDING_PER_SESSION };
    // Pending approvals of a finished session are cancelled (audit only: its event stream has already ended).
    this.sessions.onSessionEnded((tenantId, sessionId) => this.cancelForSession(tenantId, sessionId));
  }

  /**
   * `ask_user` (spec 004 AC1): the caller is identified only by its verified session credential. Returns at once;
   * the answer reaches the session later as a new message.
   */
  async ask(context: CredentialContext, input: { question: string; options?: string[] }, approvalId?: string): Promise<ApprovalRecord> {
    const question = input.question.trim();
    const options = (input.options ?? []).map((o) => o.trim());
    if (question.length === 0 || question.length > MAX_TEXT) throw new DomainError('invalid', '问题长度应为 1–2000 字');
    if (options.length > 8 || options.some((o) => o.length === 0 || o.length > 100)) throw new DomainError('invalid', '候选答案最多 8 个，每个 1–100 字');
    return this.create(context, { kind: 'question', title: titleOf(question), question, options }, approvalId);
  }

  /**
   * Tool-bus write (spec 010 AC4): the to-do, the write parameters and the audit commit together. Idempotent on
   * the id the data plane generated.
   */
  async requestWrite(context: CredentialContext, input: { connector: string; tool: string; title: string; args: Record<string, unknown> }, approvalId: string): Promise<ApprovalRecord> {
    if (this.writes === undefined) throw new DomainError('unavailable', '写操作审批未启用');
    const writes = this.writes;
    // Spec 020 domain checks replacing the constraints migration 0020 drops: an object, ≤ 8 KiB serialised (the old
    // jsonb text limit was 16,384 characters).
    if (input.args === null || typeof input.args !== 'object' || Array.isArray(input.args)) throw new DomainError('invalid', '写操作参数必须是对象');
    const json = JSON.stringify(input.args);
    if (json.length > 8192) throw new DomainError('invalid', '写操作参数过大');
    const shown = json.length > 1500 ? `${json.slice(0, 1500)}…` : json;
    // The question stays within 1–2000 characters (old column check): an over-long tool title cuts the shown parameters.
    let question = `工具：${input.title}\n参数：${shown}`;
    if (question.length > MAX_TEXT) question = `${question.slice(0, MAX_TEXT - 1)}…`;
    return this.create(context, { kind: 'write', title: `写操作：${input.title}`.slice(0, 40), question, options: [] }, approvalId, (id) =>
      writes.insert(context.tenantId, id, { connector: input.connector, tool: input.tool, args: input.args }),
    );
  }

  private async create(
    context: CredentialContext,
    a: { kind: ApprovalKind; title: string; question: string; options: string[] },
    approvalId: string | undefined,
    alsoInTransaction?: (id: string) => Promise<void>,
  ): Promise<ApprovalRecord> {
    // Executor sessions (ADR-0012) have no delivery target defined yet: refuse.
    if (context.parentSessionId !== null) throw new DomainError('forbidden', '执行者会话不能向用户提问');
    const principal = await this.tenancy.principal(context.tenantId, context.memberId);
    await this.tenancy.assertCanEnterSpace(principal, context.spaceId);
    if (approvalId !== undefined) {
      // Idempotent retry from the data plane: the same id returns the same to-do (never someone else's).
      const existing = await this.store.get(context.tenantId, approvalId);
      if (existing !== undefined) {
        if (existing.sessionId !== context.sessionId || existing.kind !== a.kind) throw new DomainError('conflict', '待办编号冲突');
        return existing;
      }
    }
    const id = approvalId ?? crypto.randomUUID();
    // To-do and audit commit together (spec 005 AC4): no audit, no to-do.
    const inserted = await this.tx.inTenant(context.tenantId, async () => {
      const result = await this.store.insert({
        id,
        tenantId: context.tenantId,
        sessionId: context.sessionId,
        spaceId: context.spaceId,
        memberId: context.memberId,
        kind: a.kind,
        title: a.title,
        question: a.question,
        options: a.options,
        expiresAt: new Date(this.clock.now().getTime() + this.config.timeoutSeconds[a.kind] * 1000),
      }, this.config.maxPendingPerSession!);
      if (typeof result !== 'string') {
        await alsoInTransaction?.(id);
        await this.audit.record({ type: 'approval.requested', tenantId: context.tenantId, actor: context.memberId, target: id, after: { kind: a.kind, sessionId: context.sessionId } });
      }
      return result;
    });
    if (inserted === 'limit') throw new DomainError('rate-limited', '待回答的问题过多，请等待用户处理后再提问');
    if (inserted === 'session-ended') throw new DomainError('unauthenticated', '会话已结束');
    const record = inserted;
    await this.sessions.events
      .append(context.tenantId, context.sessionId, 'approval.requested', {
        approvalId: record.id,
        kind: record.kind,
        title: record.title,
        question: record.question,
        options: record.options,
        expiresAt: record.expiresAt.toISOString(),
      })
      .catch(() => this.log({ event: 'session.event-dropped', type: 'approval.requested', reason: 'persist-failed', sessionId: context.sessionId }));
    return record;
  }

  async list(p: Principal, status: ApprovalStatus = 'pending'): Promise<ApprovalRecord[]> {
    const all = await this.store.listByMember(p.tenantId, p.memberId, status, LIST_LIMIT);
    const allowed = new Set<string>();
    for (const spaceId of new Set(all.map((a) => a.spaceId))) {
      if (await this.tenancy.assertCanEnterSpace(p, spaceId).then(() => true, () => false)) allowed.add(spaceId);
    }
    return all.filter((a) => allowed.has(a.spaceId));
  }

  /** Answer or reject one of the member's own pending approvals (spec 004 AC3). */
  async decide(p: Principal, id: string, input: { action: 'answer' | 'reject' | 'approve' | 'allow-once'; text?: string; attestation?: 'verified-in-source-system' }): Promise<ApprovalRecord> {
    const current = await this.store.get(p.tenantId, id);
    if (current === undefined || current.memberId !== p.memberId) throw new DomainError('not-found', '待办不存在');
    // Spec 023 AC7 (M5): the approver's statement, only with approving a write; recorded, never a control.
    if (input.attestation !== undefined && (input.attestation !== 'verified-in-source-system' || current.kind !== 'write' || input.action !== 'approve')) throw new DomainError('invalid', '核实声明只能在同意写操作时提交');
    await this.tenancy.assertCanEnterSpace(p, current.spaceId);
    // Spec 040 AC10: the member of the session row answers a native permission request (allow once / reject).
    if (current.kind === 'kernel-permission') {
      if (this.kernelPermissions === undefined) throw new DomainError('unavailable', '内核权限请求暂不可用');
      return this.kernelPermissions.decide(current, p.memberId, input.action);
    }
    if (input.action === 'allow-once') throw new DomainError('invalid', '只有内核权限请求可以允许一次');
    const allowed = current.kind === 'question' ? ['answer', 'reject'] : ['approve', 'reject'];
    if (!allowed.includes(input.action)) throw new DomainError('invalid', current.kind === 'question' ? '提问只能回答或拒绝' : '写操作只能同意或拒绝');
    if (current.kind === 'write' && this.writes === undefined) throw new DomainError('unavailable', '写操作审批未启用');
    const text = input.text?.trim() ?? '';
    if (input.action === 'answer' && (text.length === 0 || text.length > MAX_TEXT)) throw new DomainError('invalid', '答复长度应为 1–2000 字');
    const status: ApprovalStatus = input.action === 'answer' ? 'answered' : input.action === 'approve' ? 'approved' : 'rejected';
    // Decision and audit commit together; an audit failure rolls the decision back (503) and nothing is delivered.
    const resolved = await this.tx.inTenant(p.tenantId, async () => {
      const r = await this.store.resolve(p.tenantId, id, status, p.memberId, input.action === 'answer' ? text : null, true);
      if (r === undefined) throw new DomainError('conflict', current.status === 'pending' && current.expiresAt <= this.clock.now() ? '待办已超时' : '待办已被处理');
      if (r.kind === 'write' && !(await this.writes!.transition(p.tenantId, id, ['awaiting'], status === 'approved' ? 'approved' : 'void'))) {
        throw new DomainError('conflict', '待办已被处理');
      }
      await this.audit.record({ type: 'approval.decided', tenantId: p.tenantId, actor: p.memberId, target: id, after: { status, sessionId: r.sessionId, ...(input.attestation === undefined ? {} : { attestation: input.attestation }) } });
      return r;
    });
    // After commit (ADR-0016: no background work spawned inside a transaction). An approved write runs in the
    // background: the decision request returns at once (spec 010 AC4).
    if (resolved.status === 'approved') void this.executeApproved(resolved);
    else await this.finish(resolved);
    return resolved;
  }

  /** Runs an approved write through the data plane and delivers what really happened (spec 010 AC4). */
  private async executeApproved(a: ApprovalRecord): Promise<void> {
    let text: string;
    try {
      if (this.executor === undefined) throw new Error('no write executor');
      const r = await this.executor.execute(a.tenantId, a.id);
      text = r.status === 'executed' ? `已同意，执行结果：${r.text}` : r.status === 'failed' ? `已同意，执行未成功：${r.text}` : `已同意，${r.text}`;
    } catch (error) {
      text = await this.afterFailedExecution(a, String(error));
    }
    await this.finish(a, text);
  }

  /** The executor could not be reached or did not answer: tell the truth about the write's state. */
  private async afterFailedExecution(a: ApprovalRecord, error: string): Promise<string> {
    try {
      const notStarted = await this.tx.inTenant(a.tenantId, async () => {
        if (!(await this.writes!.transition(a.tenantId, a.id, ['approved'], 'failed', '未能执行'))) return false;
        await auditOrAlert(this.audit, { type: 'tool.write-failed', tenantId: a.tenantId, actor: 'system', target: a.id, after: { sessionId: a.sessionId, status: 'failed', stage: 'dispatch' } }, this.log);
        return true;
      });
      if (notStarted) return '已同意，但未能执行（数据平面暂不可用），请稍后让 agent 重新发起';
      const w = await this.writes!.get(a.tenantId, a.id);
      if (w?.status === 'executed') return `已同意，执行结果：${w.result ?? ''}`;
      if (w?.status === 'failed') return `已同意，执行未成功：${w.result ?? ''}`;
    } catch {
      // fall through: state unknown
    }
    this.log({ level: 'alert', event: 'tool.write-dispatch-failed', tenantId: a.tenantId, approvalId: a.id, error });
    return `已同意，执行结果未知，请到业务系统核实（待办 ${shortId(a.id)}）`;
  }

  /** Spec 010 C1: the data plane could not confirm a to-do it asked for: cancel it while still pending. */
  async withdraw(tenantId: string, approvalId: string): Promise<void> {
    await this.tx.inTenant(tenantId, async () => {
      const r = await this.store.resolve(tenantId, approvalId, 'cancelled', null, null);
      if (r === undefined) return;
      if (r.kind === 'write') await this.writes?.transition(tenantId, approvalId, ['awaiting'], 'void');
      await auditOrAlert(this.audit, { type: 'approval.cancelled', tenantId, actor: 'system', target: approvalId, after: { sessionId: r.sessionId, reason: 'withdrawn' } }, this.log);
    });
  }

  /**
   * Writes stuck after approval (spec 010 AC4): `approved` and never claimed (the server stopped before
   * dispatching) → failed, nothing ran; `executing` for too long (the data plane stopped mid-write) → unknown.
   */
  async sweepWrites(olderThanSeconds = 300, limit = 100): Promise<number> {
    if (this.writeSweepSource === undefined || this.writes === undefined) return 0;
    const writes = this.writes;
    let handled = 0;
    for (const [from, to, text] of [
      ['approved', 'failed', '已同意，但未能执行，请稍后让 agent 重新发起'],
      ['executing', 'unknown', '已同意，执行结果未知，请到业务系统核实'],
    ] as const) {
      for (const item of await this.writeSweepSource.stale(from, olderThanSeconds, limit)) {
        try {
          const moved = await this.tx.inTenant(item.tenantId, async () => {
            if (!(await writes.transition(item.tenantId, item.approvalId, [from], to, text))) return false;
            await auditOrAlert(this.audit, { type: 'tool.write-failed', tenantId: item.tenantId, actor: 'system', target: item.approvalId, after: { status: to, stage: 'sweep' } }, this.log);
            return true;
          });
          if (!moved) continue;
          const a = await this.store.get(item.tenantId, item.approvalId);
          if (a !== undefined) await this.finish(a, `${text}（待办 ${shortId(a.id)}）`);
          handled++;
        } catch (error) {
          this.log({ level: 'alert', event: 'tool.write-sweep-failed', tenantId: item.tenantId, approvalId: item.approvalId, error: String(error) });
        }
      }
    }
    return handled;
  }

  /** Expires pending approvals past their deadline and delivers "rejected by timeout" (spec 004 AC4). */
  async sweep(limit = 200): Promise<number> {
    if (this.sweepSource === undefined) return 0;
    let expired = 0;
    for (const item of await this.sweepSource.toExpire(limit)) {
      try {
        // Expiry always takes effect (ADR-0016 exception): the audit is written in a savepoint, failures alert.
        const resolved = await this.tx.inTenant(item.tenantId, async () => {
          const r = await this.store.resolve(item.tenantId, item.id, 'expired', null, null);
          if (r?.kind === 'write') await this.writes?.transition(item.tenantId, item.id, ['awaiting'], 'void');
          if (r !== undefined) await auditOrAlert(this.audit, { type: 'approval.expired', tenantId: item.tenantId, actor: 'system', target: item.id, after: { sessionId: r.sessionId } }, this.log);
          return r;
        });
        if (resolved === undefined) continue;
        await this.finish(resolved);
        expired++;
      } catch (error) {
        this.log({ level: 'alert', event: 'approval.sweep-failed', tenantId: item.tenantId, approvalId: item.id, error: String(error) });
      }
    }
    return expired;
  }

  /** Cancellation always takes effect (ADR-0016 exception); no session event (the stream has ended). */
  async cancelForSession(tenantId: string, sessionId: string): Promise<void> {
    await this.tx.inTenant(tenantId, async () => {
      for (const a of await this.store.cancelForSession(tenantId, sessionId)) {
        if (a.kind === 'write') await this.writes?.transition(tenantId, a.id, ['awaiting'], 'void');
        await auditOrAlert(this.audit, { type: 'approval.cancelled', tenantId, actor: 'system', target: a.id, after: { sessionId: a.sessionId } }, this.log);
      }
    });
  }

  startSweeper(intervalMs = 60_000): void {
    this.sweeper ??= setInterval(() => {
      this.sweep().catch((error: unknown) => this.log({ level: 'alert', event: 'approval.sweep-failed', error: String(error) }));
      this.sweepWrites().catch((error: unknown) => this.log({ level: 'alert', event: 'tool.write-sweep-failed', error: String(error) }));
    }, intervalMs);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** Event + delivery into the session (same serial queue as user messages). */
  private async finish(a: ApprovalRecord, text?: string): Promise<void> {
    // Spec 009 AC3: the session is being resumed after an instance restart. Never block the decision (or the
    // sweep) on it: deliver in the background once the session — not merely its instance — is back. Called after
    // the decision committed, so no background work is spawned inside a transaction (ADR-0016).
    if (await this.sessions.recoveryPending(a.tenantId, a.sessionId)) {
      void this.sessions
        .whenSessionRecovered(a.tenantId, a.sessionId, RECOVERY_DEADLINE_MS)
        .then(() => this.deliverResult(a, text))
        .catch(() => undefined);
      return;
    }
    await this.deliverResult(a, text);
  }

  private async deliverResult(a: ApprovalRecord, text?: string): Promise<void> {
    const result = text ?? (a.status === 'answered' ? `已回答：${a.answer ?? ''}` : a.status === 'expired' ? '已超时（按拒绝处理）' : '已拒绝');
    const delivered = await this.sessions.deliver(a.tenantId, a.sessionId, `[古灵待办 ${shortId(a.id)}] ${result}`, 'approval').catch(() => false);
    await this.sessions.events
      .append(a.tenantId, a.sessionId, 'approval.resolved', { approvalId: a.id, status: a.status, ...(a.answer !== null ? { answer: a.answer } : {}), delivered })
      .catch(() => this.log({ event: 'session.event-dropped', type: 'approval.resolved', reason: 'persist-failed', sessionId: a.sessionId }));
  }
}
