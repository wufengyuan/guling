// Break-glass access (spec 017 AC11–AC16, REQ-TEN-007, ADR-0022): for a limited time, the reads of one session see the
// whole space (own → space). Never writes, levels, egress, allowlists, other sessions or executors. Reviewed afterwards
// by an auditor (never by the initiator; auditors cannot start one). Every time comes from SQL now().
import { ACCESS_POLICY } from './access-policy.ts';
import { auditOrAlert, directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { can, type Principal } from './authz.ts';
import { breakGlassCapOf, type AuditEntryDto, type AuditorDirectory, type SpaceConfigStore } from './console.ts';
import { DomainError } from './errors.ts';
import type { SessionBreakGlass, SessionStore } from './sessions.ts';
import { checkFreeText } from './space-grants.ts';
import type { TodoNotifier } from './todo-signals.ts';
import type { BreakGlassLookup } from './tool-bus.ts';
import type { TenancyService } from './tenancy.ts';

export type BreakGlassEndReason = 'user' | 'expired' | 'session-closed' | 'disabled' | 'cap-lowered';
export type ReviewOutcome = 'appropriate' | 'inappropriate';
export type ReviewStatus = 'pending' | ReviewOutcome;

/** At most this many starts per member and space in 24 hours (database time). */
export const BREAK_GLASS_DAILY_LIMIT = 3;

export interface BreakGlassRecord {
  id: string;
  tenantId: string;
  sessionId: string;
  spaceId: string;
  memberId: string;
  reason: string;
  minutes: number;
  capSetBySelf: boolean;
  startedAt: Date;
  expiresAt: Date;
  endedAt: Date | null;
  endReason: BreakGlassEndReason | null;
  reviewStatus: ReviewStatus;
  reviewedBy: string | null;
  reviewedAt: Date | null;
  reviewNote: string | null;
  /** Not ended and not past its expiry (database time). */
  active: boolean;
}

export interface BreakGlassReportRow extends BreakGlassRecord {
  spaceName: string;
  memberLogin: string;
  memberDisplayName: string;
  /** Ended and not reviewed. */
  overdue: boolean;
  reviewerAuditorSince: Date | null;
  reviewerRecentAuditor: boolean;
  /** Starts by this member in this space in the last 24 hours. */
  recentCount: number;
  /** `break-glass.limit-hit` events of this member and space in the last 24 hours. */
  limitHits: number;
}

export type BreakGlassReport = Omit<BreakGlassReportRow, 'reason' | 'reviewNote' | 'tenantId'> & { reason: string | null; reviewNote: string | null };

export interface BreakGlassListFilter {
  review: 'pending' | 'all';
  spaceIds: readonly string[] | 'all';
  before?: Date;
  limit: number;
}

/** Storage port; every time is produced by SQL now(). */
export interface BreakGlassStore extends BreakGlassLookup {
  /** `select … for update` on the member's space_members row (serialises concurrent starts); false without a row. */
  lockMembership(tenantId: string, spaceId: string, memberId: string): Promise<boolean>;
  /** Ends this session's open records that expired (`expired`) or reached the current cap (`cap-lowered`; `disabled` at 0). */
  endStale(tenantId: string, sessionId: string, cap: number): Promise<{ id: string; reason: BreakGlassEndReason }[]>;
  countRecent(tenantId: string, memberId: string, spaceId: string): Promise<number>;
  /** A `space.config` audit event by this member changed breakGlassMaxMinutes of this space in the last 24 hours. */
  capSetBySelf(tenantId: string, spaceId: string, memberId: string): Promise<boolean>;
  insert(tenantId: string, r: { sessionId: string; spaceId: string; memberId: string; reason: string; minutes: number; capSetBySelf: boolean }): Promise<{ id: string; expiresAt: Date }>;
  /** Ends the session's open record (if any); returns its id. */
  /** The stored reason may differ from the requested one (an already expired record ends as `expired`). */
  endForSession(tenantId: string, sessionId: string, reason: BreakGlassEndReason): Promise<{ id: string; reason: BreakGlassEndReason } | undefined>;
  /** Sweep: ends the record when due (expired, cap 0, cap reached, session no longer running); reason computed in SQL. */
  endIfDue(tenantId: string, id: string): Promise<{ sessionId: string; reason: BreakGlassEndReason } | undefined>;
  get(tenantId: string, id: string): Promise<BreakGlassRecord | undefined>;
  list(tenantId: string, filter: BreakGlassListFilter): Promise<BreakGlassReportRow[]>;
  report(tenantId: string, id: string): Promise<BreakGlassReportRow | undefined>;
  /**
   * Conditional update: pending, ended, reviewer ≠ initiator, reviewer an active member holding `auditor` (checked
   * inside the statement). False when nothing changed.
   */
  review(tenantId: string, id: string, reviewerId: string, outcome: ReviewOutcome, note: string | null): Promise<boolean>;
  /** `tool.called` / `tool.write-*` / `handle.revealed` (spec 023 AC5) audit of the session from the first break-glass start to the session's end. */
  sessionAudit(tenantId: string, id: string): Promise<AuditEntryDto[]>;
}

export interface BreakGlassSweepSource {
  toEnd(limit: number): Promise<{ tenantId: string; id: string }[]>;
}

class RateLimited extends Error {}

export class BreakGlassService implements SessionBreakGlass {
  private readonly store: BreakGlassStore;
  private readonly sessions: Pick<SessionStore, 'get'>;
  private readonly events: { append(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<unknown> };
  private readonly tenancy: Pick<TenancyService, 'assertCanEnterSpace'>;
  private readonly configs: Pick<SpaceConfigStore, 'read'>;
  private readonly auditors: AuditorDirectory;
  private readonly notifier: Pick<TodoNotifier, 'reviewChanged'> | undefined;
  private readonly sweepSource: BreakGlassSweepSource | undefined;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(deps: {
    store: BreakGlassStore;
    sessions: Pick<SessionStore, 'get'>;
    events: { append(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<unknown> };
    tenancy: Pick<TenancyService, 'assertCanEnterSpace'>;
    configs: Pick<SpaceConfigStore, 'read'>;
    auditors: AuditorDirectory;
    notifier?: Pick<TodoNotifier, 'reviewChanged'>;
    sweepSource?: BreakGlassSweepSource;
    audit: AuditSink;
    tx?: Transactor;
    log?: (event: Record<string, unknown>) => void;
  }) {
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.events = deps.events;
    this.tenancy = deps.tenancy;
    this.configs = deps.configs;
    this.auditors = deps.auditors;
    this.notifier = deps.notifier;
    this.sweepSource = deps.sweepSource;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.log = deps.log ?? (() => undefined);
  }

  private notifyAuditors(tenantId: string): void {
    void this.notifier?.reviewChanged(tenantId).catch(() => undefined);
  }

  private endedEvent(tenantId: string, sessionId: string, breakGlassId: string, reason: BreakGlassEndReason): Promise<void> {
    return this.events.append(tenantId, sessionId, 'break-glass.ended', { breakGlassId, reason }).then(
      () => undefined,
      () => this.log({ event: 'session.event-dropped', type: 'break-glass.ended', sessionId }),
    );
  }

  /** AC12. Users only, through the workbench: no tool can reach this. */
  async start(p: Principal, sessionId: string, input: { reason: string; minutes: number }): Promise<{ id: string; sessionId: string; expiresAt: Date }> {
    const s = await this.sessions.get(p.tenantId, sessionId);
    if (s === undefined || s.memberId !== p.memberId) throw new DomainError('not-found', '会话不存在');
    if (s.status !== 'active') throw new DomainError('conflict', '会话不在进行中');
    // Guling sessions are never executor sessions (executors only exist as credentials with a parent session);
    // auth_tool_context additionally never raises the scope for a credential with a parent session.
    if ((s as { parentSessionId?: string | null }).parentSessionId) throw new DomainError('forbidden', '执行者会话不能发起紧急访问', { publicCode: 'break-glass-executor' });
    // Spec 036 AC6: a draft trial session never raises its scope.
    if (s.presetKind === 'draft') throw new DomainError('conflict', '试跑会话不能发起紧急访问', { publicCode: 'break-glass-not-allowed' });
    await this.tenancy.assertCanEnterSpace(p, s.spaceId);
    if (p.memberships?.has(s.spaceId) !== true || p.spaceGrants?.has(s.spaceId) !== false) {
      throw new DomainError('forbidden', '只有该空间的正式成员（且在该空间没有临时授权）可以发起紧急访问', { publicCode: 'break-glass-grant-only' });
    }
    // Separation of duties: auditors review, they never start one (database trigger as second line).
    if (p.tenantRoles.includes('auditor')) throw new DomainError('conflict', '审计员不能发起紧急访问', { publicCode: 'break-glass-auditor' });
    const purposes = ACCESS_POLICY.purposes as Record<string, { breakGlass: boolean }>;
    if (!Object.hasOwn(purposes, s.purpose) || purposes[s.purpose]!.breakGlass !== true) throw new DomainError('forbidden', '该用途的会话不能发起紧急访问', { publicCode: 'break-glass-purpose' });
    const raw = await this.configs.read(p.tenantId, s.spaceId);
    if (raw === undefined) throw new DomainError('not-found', '会话不存在');
    const cap = breakGlassCapOf(raw.raw);
    if (cap === 0) throw new DomainError('forbidden', '本空间未开启紧急访问', { publicCode: 'break-glass-disabled' });
    if (!Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > cap) throw new DomainError('invalid', `紧急访问时长须为 1–${cap} 分钟`);
    if ((await this.auditors.countActiveAuditors(p.tenantId, p.memberId)) < 1) throw new DomainError('conflict', '租户内没有可以审查紧急访问的审计员', { publicCode: 'no-auditor' });
    const scope = raw.raw.defaultScope ?? 'own';
    if (scope === 'space') throw new DomainError('conflict', '本空间默认已可查看全部对象，不需要紧急访问', { publicCode: 'break-glass-not-needed' });
    if (scope !== 'own') throw new DomainError('unavailable', '服务暂不可用');
    checkFreeText(input.reason, 10, 500, '理由');
    let stale: { id: string; reason: BreakGlassEndReason }[] = [];
    let started: { id: string; expiresAt: Date };
    try {
      started = await this.tx.inTenant(p.tenantId, async () => {
        if (!(await this.store.lockMembership(p.tenantId, s.spaceId, p.memberId))) throw new DomainError('forbidden', '只有该空间的正式成员可以发起紧急访问', { publicCode: 'break-glass-grant-only' });
        // An expired record not yet swept must not block a new start (AC12).
        stale = await this.store.endStale(p.tenantId, sessionId, cap);
        for (const e of stale) await auditOrAlert(this.audit, { type: 'break-glass.ended', tenantId: p.tenantId, actor: 'system', target: sessionId, after: { breakGlassId: e.id, reason: e.reason } }, this.log);
        if ((await this.store.activeFor(p.tenantId, sessionId)) !== undefined) throw new DomainError('conflict', '本会话已在紧急访问中', { publicCode: 'break-glass-active' });
        if ((await this.store.countRecent(p.tenantId, p.memberId, s.spaceId)) >= BREAK_GLASS_DAILY_LIMIT) throw new RateLimited();
        const capSetBySelf = await this.store.capSetBySelf(p.tenantId, s.spaceId, p.memberId);
        let r: { id: string; expiresAt: Date };
        try {
          r = await this.store.insert(p.tenantId, { sessionId, spaceId: s.spaceId, memberId: p.memberId, reason: input.reason, minutes: input.minutes, capSetBySelf });
        } catch (error) {
          if ((error as { code?: string }).code === '23505') throw new DomainError('conflict', '本会话已在紧急访问中', { publicCode: 'break-glass-active' });
          throw error;
        }
        await this.audit.record({ type: 'break-glass.started', tenantId: p.tenantId, actor: p.memberId, target: sessionId, after: { breakGlassId: r.id, spaceId: s.spaceId, minutes: input.minutes, expiresAt: r.expiresAt.toISOString() } });
        await this.events.append(p.tenantId, sessionId, 'break-glass.started', { breakGlassId: r.id, expiresAt: r.expiresAt.toISOString() });
        return r;
      });
    } catch (error) {
      if (!(error instanceof RateLimited)) throw error;
      // Own transaction (the start rolled back); a failing audit still refuses, with an alert.
      await auditOrAlert(this.audit, { type: 'break-glass.limit-hit', tenantId: p.tenantId, actor: p.memberId, target: sessionId, after: { spaceId: s.spaceId, limit: BREAK_GLASS_DAILY_LIMIT } }, this.log);
      this.notifyAuditors(p.tenantId);
      throw new DomainError('rate-limited', `同一空间 24 小时内至多发起 ${BREAK_GLASS_DAILY_LIMIT} 次紧急访问`, { publicCode: 'break-glass-rate-limited' });
    }
    for (const e of stale) await this.endedEvent(p.tenantId, sessionId, e.id, e.reason);
    if (stale.length > 0) this.notifyAuditors(p.tenantId);
    return { id: started.id, sessionId, expiresAt: started.expiresAt };
  }

  /** AC14: the user ends it; idempotent; always takes effect (exception path). */
  async end(p: Principal, sessionId: string): Promise<void> {
    const s = await this.sessions.get(p.tenantId, sessionId);
    if (s === undefined || s.memberId !== p.memberId) throw new DomainError('not-found', '会话不存在');
    const ended = await this.tx.inTenant(p.tenantId, async () => {
      const e = await this.store.endForSession(p.tenantId, sessionId, 'user');
      if (e !== undefined) await auditOrAlert(this.audit, { type: 'break-glass.ended', tenantId: p.tenantId, actor: p.memberId, target: sessionId, after: { breakGlassId: e.id, reason: e.reason } }, this.log);
      return e;
    });
    if (ended === undefined) return;
    await this.endedEvent(p.tenantId, sessionId, ended.id, ended.reason);
    this.notifyAuditors(p.tenantId);
  }

  /** SessionBreakGlass: inside the session's close transaction (exception path). */
  async endForSession(tenantId: string, sessionId: string): Promise<{ id: string; reason: BreakGlassEndReason } | undefined> {
    const e = await this.store.endForSession(tenantId, sessionId, 'session-closed');
    if (e !== undefined) await auditOrAlert(this.audit, { type: 'break-glass.ended', tenantId, actor: 'system', target: sessionId, after: { breakGlassId: e.id, reason: e.reason } }, this.log);
    return e;
  }

  async ended(tenantId: string, sessionId: string, ended: { id: string; reason: string }): Promise<void> {
    await this.endedEvent(tenantId, sessionId, ended.id, ended.reason as BreakGlassEndReason);
    this.notifyAuditors(tenantId);
  }

  /** Every 60 s: ends expired, disabled and cap-lowered records (exception path); one transaction per item. */
  async sweep(limit = 200): Promise<number> {
    if (this.sweepSource === undefined) return 0;
    let done = 0;
    for (const item of await this.sweepSource.toEnd(limit)) {
      try {
        const r = await this.tx.inTenant(item.tenantId, async () => {
          const ended = await this.store.endIfDue(item.tenantId, item.id);
          if (ended !== undefined) await auditOrAlert(this.audit, { type: 'break-glass.ended', tenantId: item.tenantId, actor: 'system', target: ended.sessionId, after: { breakGlassId: item.id, reason: ended.reason } }, this.log);
          return ended;
        });
        if (r === undefined) continue;
        await this.endedEvent(item.tenantId, r.sessionId, item.id, r.reason);
        this.notifyAuditors(item.tenantId);
        done++;
      } catch (error) {
        this.log({ level: 'alert', event: 'break-glass.sweep-failed', tenantId: item.tenantId, breakGlassId: item.id, error: String(error) });
      }
    }
    return done;
  }

  /** AC16 report: auditors see the tenant; owners only their spaces and only metadata; anyone else 403. */
  async list(p: Principal, input: { review?: 'pending' | 'all'; spaceId?: string; before?: Date; limit?: number }): Promise<BreakGlassReport[]> {
    let spaceIds: readonly string[] | 'all';
    if (can(p, 'break-glass.review')) spaceIds = input.spaceId !== undefined ? [input.spaceId] : 'all';
    else {
      const owned = [...p.spaceRoles.keys()].filter((id) => can(p, 'break-glass.list', { spaceId: id }));
      if (owned.length === 0) throw new DomainError('forbidden', '没有权限执行该操作');
      if (input.spaceId !== undefined && !owned.includes(input.spaceId)) throw new DomainError('forbidden', '没有权限执行该操作');
      spaceIds = input.spaceId !== undefined ? [input.spaceId] : owned;
    }
    const rows = await this.store.list(p.tenantId, { review: input.review ?? 'pending', spaceIds, ...(input.before ? { before: input.before } : {}), limit: Math.min(Math.max(input.limit ?? 100, 1), 200) });
    return rows.map((r) => this.view(p, r));
  }

  async sessionAudit(p: Principal, id: string): Promise<AuditEntryDto[]> {
    if (!can(p, 'break-glass.review')) throw new DomainError('forbidden', '没有权限执行该操作');
    if ((await this.store.get(p.tenantId, id)) === undefined) throw new DomainError('not-found', '紧急访问记录不存在');
    return this.store.sessionAudit(p.tenantId, id);
  }

  async review(p: Principal, id: string, input: { outcome: ReviewOutcome; note?: string }): Promise<BreakGlassReport> {
    if (!can(p, 'break-glass.review')) throw new DomainError('forbidden', '只有审计员可以审查紧急访问');
    const row = await this.store.get(p.tenantId, id);
    if (row === undefined) throw new DomainError('not-found', '紧急访问记录不存在');
    if (row.memberId === p.memberId) throw new DomainError('forbidden', '不能审查自己发起的紧急访问');
    // An owner of the space can tune its cap: reviewing that space's records would be self-review (SQL re-checks too).
    if ((p.spaceRoles.get(row.spaceId) ?? []).includes('space_owner')) throw new DomainError('forbidden', '空间负责人不能审查本空间的紧急访问');
    const note = input.note === undefined || input.note === '' ? null : input.note;
    if (note !== null) checkFreeText(note, 0, 500, '审查说明');
    await this.tx.inTenant(p.tenantId, async () => {
      if (!(await this.store.review(p.tenantId, id, p.memberId, input.outcome, note))) {
        const now = await this.store.get(p.tenantId, id);
        if (now === undefined) throw new DomainError('not-found', '紧急访问记录不存在');
        if (now.endedAt === null) throw new DomainError('conflict', '紧急访问尚未结束，结束后才能审查');
        if (now.reviewStatus !== 'pending') throw new DomainError('conflict', '该紧急访问已审查');
        throw new DomainError('forbidden', '只有状态正常的审计员可以审查紧急访问');
      }
      await this.audit.record({ type: 'break-glass.reviewed', tenantId: p.tenantId, actor: p.memberId, target: id, after: { breakGlassId: id, outcome: input.outcome } });
    });
    this.notifyAuditors(p.tenantId);
    const report = await this.store.report(p.tenantId, id);
    if (report === undefined) throw new DomainError('not-found', '紧急访问记录不存在');
    return this.view(p, report);
  }

  private view(p: Principal, r: BreakGlassReportRow): BreakGlassReport {
    const { reason, reviewNote, tenantId: _t, ...rest } = r;
    const readable = can(p, 'break-glass.read-reason', { ownerMemberId: r.memberId });
    return { ...rest, reason: readable ? reason : null, reviewNote: readable ? reviewNote : null };
  }
}
