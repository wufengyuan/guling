// Human in the loop (spec 004, ADR-0013): questions become to-dos; answers return to the session as messages.
import type { Principal } from './authz.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import type { CredentialContext } from './credentials.ts';
import { DomainError } from './errors.ts';
import { RECOVERY_DEADLINE_MS, type SessionService } from './sessions.ts';
import { auditOrAlert, directTransactor, type AuditSink, type Transactor } from './audit.ts';
import type { TenancyService } from './tenancy.ts';
import { normalizeForRules, sensitiveFindings } from './workspace.ts';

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
  private sweeper: ReturnType<typeof setInterval> | undefined;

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
  }) {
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
    // To-do and audit commit together (spec 005 AC4): no audit, no to-do.
    const inserted = await this.tx.inTenant(context.tenantId, async () => {
      const result = await this.store.insert({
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
      if (typeof result !== 'string') {
        await this.audit.record({ type: 'approval.requested', tenantId: context.tenantId, actor: context.memberId, target: id, after: { kind: 'question', sessionId: context.sessionId } });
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
  async decide(p: Principal, id: string, input: { action: 'answer' | 'reject'; text?: string }): Promise<ApprovalRecord> {
    const current = await this.store.get(p.tenantId, id);
    if (current === undefined || current.memberId !== p.memberId) throw new DomainError('not-found', '待办不存在');
    await this.tenancy.assertCanEnterSpace(p, current.spaceId);
    if (current.kind !== 'question') throw new DomainError('invalid', '此类待办暂不支持处理');
    const text = input.text?.trim() ?? '';
    if (input.action === 'answer' && (text.length === 0 || text.length > MAX_TEXT)) throw new DomainError('invalid', '答复长度应为 1–2000 字');
    const status: ApprovalStatus = input.action === 'answer' ? 'answered' : 'rejected';
    // Decision and audit commit together; an audit failure rolls the decision back (503) and nothing is delivered.
    const resolved = await this.tx.inTenant(p.tenantId, async () => {
      const r = await this.store.resolve(p.tenantId, id, status, p.memberId, input.action === 'answer' ? text : null, true);
      if (r === undefined) throw new DomainError('conflict', current.status === 'pending' && current.expiresAt <= this.clock.now() ? '待办已超时' : '待办已被处理');
      await this.audit.record({ type: 'approval.decided', tenantId: p.tenantId, actor: p.memberId, target: id, after: { status, sessionId: r.sessionId } });
      return r;
    });
    await this.finish(resolved); // after commit
    return resolved;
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
        await auditOrAlert(this.audit, { type: 'approval.cancelled', tenantId, actor: 'system', target: a.id, after: { sessionId: a.sessionId } }, this.log);
      }
    });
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

  /** Event + delivery into the session (same serial queue as user messages). */
  private async finish(a: ApprovalRecord): Promise<void> {
    // Spec 009 AC3: the session is being resumed after an instance restart. Never block the decision (or the
    // sweep) on it: deliver in the background once the session — not merely its instance — is back. Called after
    // the decision committed, so no background work is spawned inside a transaction (ADR-0016).
    if (await this.sessions.recoveryPending(a.tenantId, a.sessionId)) {
      void this.sessions
        .whenSessionRecovered(a.tenantId, a.sessionId, RECOVERY_DEADLINE_MS)
        .then(() => this.deliverResult(a))
        .catch(() => undefined);
      return;
    }
    await this.deliverResult(a);
  }

  private async deliverResult(a: ApprovalRecord): Promise<void> {
    const result = a.status === 'answered' ? `已回答：${a.answer ?? ''}` : a.status === 'expired' ? '已超时（按拒绝处理）' : '已拒绝';
    const delivered = await this.sessions.deliver(a.tenantId, a.sessionId, `[古灵待办 ${shortId(a.id)}] ${result}`, 'approval').catch(() => false);
    await this.sessions.events
      .append(a.tenantId, a.sessionId, 'approval.resolved', { approvalId: a.id, status: a.status, ...(a.answer !== null ? { answer: a.answer } : {}), delivered })
      .catch(() => this.log({ event: 'session.event-dropped', type: 'approval.resolved', reason: 'persist-failed', sessionId: a.sessionId }));
  }
}
