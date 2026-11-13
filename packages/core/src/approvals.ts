// Human in the loop (spec 004, ADR-0013): questions become to-dos; answers return to the session as messages.
import type { Principal } from './authz.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { CredentialContext } from './credentials.ts';
import { DomainError } from './errors.ts';
import type { SessionService } from './sessions.ts';
import type { AuditSink, TenancyService } from './tenancy.ts';
import { sensitiveFindings } from './workspace.ts';

export type ApprovalKind = 'question' | 'write';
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
}

export type NewApproval = Omit<ApprovalRecord, 'status' | 'answer' | 'decidedBy' | 'createdAt' | 'decidedAt'>;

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
  /** Undo a resolution (audit failed): back to pending with the decision fields cleared. */
  reopen(tenantId: string, id: string, fromStatus: ApprovalStatus): Promise<boolean>;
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

export const DEFAULT_APPROVAL_TIMEOUTS: Record<ApprovalKind, number> = { question: 1800, write: 86400 };
export const MAX_PENDING_PER_SESSION = 20;
const LIST_LIMIT = 200;
const MAX_TEXT = 2000;

const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8);
const titleOf = (question: string) => (sensitiveFindings(question).length > 0 ? '待回答的问题' : question.slice(0, 40));

export class ApprovalService {
  private readonly store: ApprovalStore;
  private readonly sweepSource: ApprovalSweepSource | undefined;
  private readonly sessions: SessionService;
  private readonly tenancy: TenancyService;
  private readonly audit: AuditSink;
  private readonly clock: Clock;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly config: ApprovalConfig;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(deps: {
    store: ApprovalStore;
    sessions: SessionService;
    tenancy: TenancyService;
    audit: AuditSink;
    sweepSource?: ApprovalSweepSource;
    clock?: Clock;
    log?: (event: Record<string, unknown>) => void;
    config?: Partial<ApprovalConfig>;
  }) {
    this.store = deps.store;
    this.sweepSource = deps.sweepSource;
    this.sessions = deps.sessions;
    this.tenancy = deps.tenancy;
    this.audit = deps.audit;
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
  async ask(context: CredentialContext, input: { question: string; options?: string[] }): Promise<ApprovalRecord> {
    // Executor sessions (ADR-0012) have no delivery target defined yet: refuse.
    if (context.parentSessionId !== null) throw new DomainError('forbidden', '执行者会话不能向用户提问');
    const principal = await this.tenancy.principal(context.tenantId, context.memberId);
    await this.tenancy.assertCanEnterSpace(principal, context.spaceId);
    const question = input.question.trim();
    const options = (input.options ?? []).map((o) => o.trim());
    if (question.length === 0 || question.length > MAX_TEXT) throw new DomainError('invalid', '问题长度应为 1–2000 字');
    if (options.length > 8 || options.some((o) => o.length === 0 || o.length > 100)) throw new DomainError('invalid', '候选答案最多 8 个，每个 1–100 字');
    const id = crypto.randomUUID();
    // Audit first (fail closed): no audit, no to-do.
    await this.audit.record({ type: 'approval.requested', tenantId: context.tenantId, actor: context.memberId, target: id, after: { kind: 'question', sessionId: context.sessionId } });
    let inserted: ApprovalRecord | 'limit' | 'session-ended';
    try {
      inserted = await this.store.insert({
        id,
        tenantId: context.tenantId,
        sessionId: context.sessionId,
        spaceId: context.spaceId,
        memberId: context.memberId,
        kind: 'question',
        title: titleOf(question),
        question,
        options,
        expiresAt: new Date(this.clock.now().getTime() + this.config.timeoutSeconds.question * 1000),
      }, this.config.maxPendingPerSession!);
    } catch (error) {
      await this.auditOrAlert({ type: 'approval.request-failed', tenantId: context.tenantId, actor: context.memberId, target: id });
      throw error;
    }
    if (typeof inserted === 'string') {
      await this.auditOrAlert({ type: 'approval.request-failed', tenantId: context.tenantId, actor: context.memberId, target: id, after: { reason: inserted } });
      if (inserted === 'limit') throw new DomainError('rate-limited', '待回答的问题过多，请等待用户处理后再提问');
      throw new DomainError('unauthenticated', '会话已结束');
    }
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
  async decide(p: Principal, id: string, input: { action: 'answer' | 'reject'; text?: string }): Promise<ApprovalRecord> {
    const current = await this.store.get(p.tenantId, id);
    if (current === undefined || current.memberId !== p.memberId) throw new DomainError('not-found', '待办不存在');
    await this.tenancy.assertCanEnterSpace(p, current.spaceId);
    if (current.kind !== 'question') throw new DomainError('invalid', '此类待办暂不支持处理');
    const text = input.text?.trim() ?? '';
    if (input.action === 'answer' && (text.length === 0 || text.length > MAX_TEXT)) throw new DomainError('invalid', '答复长度应为 1–2000 字');
    const status: ApprovalStatus = input.action === 'answer' ? 'answered' : 'rejected';
    const resolved = await this.store.resolve(p.tenantId, id, status, p.memberId, input.action === 'answer' ? text : null, true);
    if (resolved === undefined) {
      throw new DomainError('conflict', current.status === 'pending' && current.expiresAt <= this.clock.now() ? '待办已超时' : '待办已被处理');
    }
    try {
      await this.audit.record({ type: 'approval.decided', tenantId: p.tenantId, actor: p.memberId, target: id, after: { status } });
    } catch {
      // Fail closed: undo the decision and deliver nothing.
      const reopened = await this.store.reopen(p.tenantId, id, status).catch(() => false);
      if (!reopened) this.log({ level: 'alert', event: 'approval.reopen-failed', tenantId: p.tenantId, approvalId: id });
      throw new DomainError('unavailable', '审计暂不可用，处理未生效，请稍后再试');
    }
    await this.finish(resolved);
    return resolved;
  }

  /** Expires pending approvals past their deadline and delivers "rejected by timeout" (spec 004 AC4). */
  async sweep(limit = 200): Promise<number> {
    if (this.sweepSource === undefined) return 0;
    let expired = 0;
    for (const item of await this.sweepSource.toExpire(limit)) {
      try {
        const resolved = await this.store.resolve(item.tenantId, item.id, 'expired', null, null);
        if (resolved === undefined) continue;
        await this.auditOrAlert({ type: 'approval.expired', tenantId: item.tenantId, actor: 'system', target: item.id });
        await this.finish(resolved);
        expired++;
      } catch (error) {
        this.log({ level: 'alert', event: 'approval.sweep-failed', tenantId: item.tenantId, approvalId: item.id, error: String(error) });
      }
    }
    return expired;
  }

  async cancelForSession(tenantId: string, sessionId: string): Promise<void> {
    for (const a of await this.store.cancelForSession(tenantId, sessionId)) {
      await this.auditOrAlert({ type: 'approval.cancelled', tenantId, actor: 'system', target: a.id });
    }
  }

  startSweeper(intervalMs = 60_000): void {
    this.sweeper ??= setInterval(() => {
      this.sweep().catch((error: unknown) => this.log({ level: 'alert', event: 'approval.sweep-failed', error: String(error) }));
    }, intervalMs);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  /** For system-side transitions that already happened: an audit failure must be loud, not fatal. */
  private async auditOrAlert(event: Parameters<AuditSink['record']>[0]): Promise<void> {
    try {
      // `await` inside try also catches sinks that throw synchronously.
      await this.audit.record(event);
    } catch (error) {
      this.log({ level: 'alert', event: 'approval.audit-failed', tenantId: event.tenantId, approvalId: event.target, auditType: event.type, error: String(error) });
    }
  }

  /** Event + delivery into the session (same serial queue as user messages). */
  private async finish(a: ApprovalRecord): Promise<void> {
    const result = a.status === 'answered' ? `已回答：${a.answer ?? ''}` : a.status === 'expired' ? '已超时（按拒绝处理）' : '已拒绝';
    const delivered = await this.sessions.deliver(a.tenantId, a.sessionId, `[古灵待办 ${shortId(a.id)}] ${result}`, 'approval').catch(() => false);
    await this.sessions.events
      .append(a.tenantId, a.sessionId, 'approval.resolved', { approvalId: a.id, status: a.status, ...(a.answer !== null ? { answer: a.answer } : {}), delivered })
      .catch(() => this.log({ event: 'session.event-dropped', type: 'approval.resolved', reason: 'persist-failed', sessionId: a.sessionId }));
  }
}
