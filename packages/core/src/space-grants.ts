// Cross-space temporary grants (spec 017 AC7–AC10, REQ-TEN-006, ADR-0022): request → the target space's owner decides →
// valid for a fixed time by database time → ends. Every time comes from SQL now(); the application never passes one.
import { auditOrAlert, directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { can, PRIVILEGED_SPACE_ROLES, type Principal } from './authz.ts';
import type { CredentialService } from './credentials.ts';
import { spaceConfigOf, type SpaceConfigStore } from './console.ts';
import { DomainError } from './errors.ts';
import type { TodoNotifier } from './todo-signals.ts';
import type { TenancyRepo } from './tenancy.ts';
import { sensitiveFindings } from './workspace.ts';

export type SpaceGrantStatus = 'pending' | 'approved' | 'rejected' | 'ended';
export const SPACE_GRANT_STATUSES: readonly SpaceGrantStatus[] = ['pending', 'approved', 'rejected', 'ended'];
export type SpaceGrantEndReason = 'withdrawn' | 'relinquished' | 'revoked' | 'expired' | 'request-expired' | 'superseded';

export interface SpaceGrantRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  spaceName: string;
  memberId: string;
  memberLogin: string;
  memberDisplayName: string;
  reason: string;
  durationMinutes: number;
  status: SpaceGrantStatus;
  endReason: SpaceGrantEndReason | null;
  roles: string[] | null;
  requestedAt: Date;
  requestExpiresAt: Date;
  decidedBy: string | null;
  decidedAt: Date | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  endedAt: Date | null;
  /** Computed by the database: a pending request past its 24 hours. */
  requestExpired: boolean;
}

/** What callers see: the reason only when they may read it, grantable roles only for an owner's pending item. */
export type SpaceGrantView = Omit<SpaceGrantRecord, 'reason' | 'requestExpired' | 'tenantId' | 'decidedBy'> & { reason: string | null; grantableRoles?: string[] };

/** Storage port; every time is produced by SQL now(). */
export interface SpaceGrantStore {
  /**
   * Serialises requests of one member for one space (transaction-scoped lock) and returns how many the member made for
   * it in the last 24 hours (database time).
   */
  lockAndCountRecent(tenantId: string, spaceId: string, memberId: string): Promise<number>;
  /** 'exists' when the member already has a pending or approved grant for the space (partial unique index). */
  insert(tenantId: string, g: { spaceId: string; memberId: string; reason: string; durationMinutes: number }): Promise<SpaceGrantRecord | 'exists'>;
  get(tenantId: string, id: string): Promise<SpaceGrantRecord | undefined>;
  listForMember(tenantId: string, memberId: string, status?: SpaceGrantStatus): Promise<SpaceGrantRecord[]>;
  listManaged(tenantId: string, spaceIds: readonly string[] | 'all', status?: SpaceGrantStatus): Promise<SpaceGrantRecord[]>;
  /**
   * Conditional update; undefined when nothing changed. Inside the statement: pending and not past its request
   * window, decider ≠ requester, decider is an active space_owner of the space, requester still not a member.
   * Approving sets starts_at = now(), expires_at = now() + duration.
   */
  decide(tenantId: string, id: string, deciderId: string, action: 'approve' | 'reject', roles: readonly string[] | null): Promise<SpaceGrantRecord | undefined>;
  /**
   * Conditional update to `ended` from one of `from`; 'expired' / 'request-expired' also require the deadline to have
   * passed (database time). Returns the grant's member and space, undefined when nothing changed.
   */
  end(tenantId: string, id: string, from: readonly SpaceGrantStatus[], endReason: SpaceGrantEndReason, endedBy: string | null): Promise<{ memberId: string; spaceId: string } | undefined>;
  /** Ends the member's pending or approved grant for the space (supersession by membership). */
  endActiveFor(tenantId: string, spaceId: string, memberId: string, endReason: 'superseded', endedBy: string): Promise<{ id: string }[]>;
  /** Active spaces with grantRequestsAllowed, an active owner other than the member, and the member not a member. */
  grantableSpaces(tenantId: string, memberId: string): Promise<{ id: string; name: string }[]>;
}

export interface GrantSweepSource {
  toExpire(limit: number): Promise<{ tenantId: string; id: string; kind: 'expired' | 'request-expired' }[]>;
}

export const GRANT_MIN_MINUTES = 15;
export const GRANT_MAX_MINUTES = 4320;
export const MAX_GRANT_ROLES = 8;
/** At most this many requests per member and target space in 24 hours (database time). */
export const GRANT_REQUEST_DAILY_LIMIT = 5;

class RateLimited extends Error {}
const ROLE = /^[a-z][a-z0-9_-]{1,31}$/;

/** Reason / note rules (spec 017 AC19): never echoes the text, never logs it. */
export function checkFreeText(text: string, min: number, max: number, field: string): void {
  const n = [...text].length;
  if (n < min || n > max) throw new DomainError('invalid', min > 0 ? `${field}须为 ${min}–${max} 个字` : `${field}不能超过 ${max} 个字`);
  if (sensitiveFindings(text).length > 0) {
    throw new DomainError('invalid', `${field}疑似包含身份证号、手机号或病历号等标识，请删除后重试`, { publicCode: 'reason-has-identifier' });
  }
}

/** Grantable roles = the space's current allowlist role keys minus the built-in privileged roles (an allow rule). */
export function grantableRolesOf(toolAllowlist: Record<string, string[]>): string[] {
  return Object.keys(toolAllowlist).filter((r) => ROLE.test(r) && !PRIVILEGED_SPACE_ROLES.includes(r)).toSorted();
}

export class SpaceGrantService {
  private readonly store: SpaceGrantStore;
  private readonly spaces: Pick<TenancyRepo, 'getSpace'>;
  private readonly configs: Pick<SpaceConfigStore, 'read'>;
  private readonly credentials: Pick<CredentialService, 'revokeForMemberSpace'>;
  private readonly sessions: { closeSessions(tenantId: string, sessionIds: readonly string[], reason: 'grant-ended'): Promise<number> };
  private readonly owners: { spaceOwners(tenantId: string, spaceId: string): Promise<string[]> };
  private readonly notifier: Pick<TodoNotifier, 'grantChanged'> | undefined;
  private readonly sweepSource: GrantSweepSource | undefined;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(deps: {
    store: SpaceGrantStore;
    spaces: Pick<TenancyRepo, 'getSpace'>;
    configs: Pick<SpaceConfigStore, 'read'>;
    credentials: Pick<CredentialService, 'revokeForMemberSpace'>;
    sessions: { closeSessions(tenantId: string, sessionIds: readonly string[], reason: 'grant-ended'): Promise<number> };
    owners: { spaceOwners(tenantId: string, spaceId: string): Promise<string[]> };
    notifier?: Pick<TodoNotifier, 'grantChanged'>;
    sweepSource?: GrantSweepSource;
    audit: AuditSink;
    tx?: Transactor;
    log?: (event: Record<string, unknown>) => void;
  }) {
    this.store = deps.store;
    this.spaces = deps.spaces;
    this.configs = deps.configs;
    this.credentials = deps.credentials;
    this.sessions = deps.sessions;
    this.owners = deps.owners;
    this.notifier = deps.notifier;
    this.sweepSource = deps.sweepSource;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.log = deps.log ?? (() => undefined);
  }

  private notify(tenantId: string, spaceId: string, memberId: string): void {
    void this.notifier?.grantChanged(tenantId, spaceId, memberId).catch(() => undefined);
  }

  /** Space status and config; undefined for a missing, disabled or (RLS-hidden) other tenant's space. */
  private async activeSpace(tenantId: string, spaceId: string): Promise<{ name: string; config: ReturnType<typeof spaceConfigOf> } | undefined> {
    const space = await this.spaces.getSpace(tenantId, spaceId);
    if (space === undefined || space.status !== 'active') return undefined;
    const raw = await this.configs.read(tenantId, spaceId);
    if (raw === undefined) return undefined;
    return { name: space.name, config: spaceConfigOf(raw.raw) };
  }

  /** AC7: a space without grantRequestsAllowed is indistinguishable from a missing one (404). */
  async request(p: Principal, input: { spaceId: string; reason: string; durationMinutes: number }): Promise<SpaceGrantView> {
    if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < GRANT_MIN_MINUTES || input.durationMinutes > GRANT_MAX_MINUTES) throw new DomainError('invalid', '授权时长须为 15 分钟至 72 小时');
    checkFreeText(input.reason, 10, 500, '理由');
    const space = await this.activeSpace(p.tenantId, input.spaceId);
    if (space === undefined || !space.config.grantRequestsAllowed) throw new DomainError('not-found', '空间不存在');
    // A regular member has nothing to request; unknown membership counts as membership (fail closed).
    if (p.memberships === undefined || p.memberships.has(input.spaceId)) throw new DomainError('conflict', '你已是该空间成员', { publicCode: 'already-member' });
    const owners = (await this.owners.spaceOwners(p.tenantId, input.spaceId)).filter((o) => o !== p.memberId);
    if (owners.length === 0) throw new DomainError('conflict', '该空间暂无可以处理申请的负责人', { publicCode: 'grant-no-owner' });
    let row: SpaceGrantRecord;
    try {
      row = await this.tx.inTenant(p.tenantId, async () => {
        if ((await this.store.lockAndCountRecent(p.tenantId, input.spaceId, p.memberId)) >= GRANT_REQUEST_DAILY_LIMIT) throw new RateLimited();
        const inserted = await this.store.insert(p.tenantId, { spaceId: input.spaceId, memberId: p.memberId, reason: input.reason, durationMinutes: input.durationMinutes });
        if (inserted === 'exists') throw new DomainError('conflict', '你对该空间已有待处理或生效中的授权', { publicCode: 'grant-exists' });
        await this.audit.record({ type: 'space-grant.requested', tenantId: p.tenantId, actor: p.memberId, target: inserted.id, after: { spaceId: input.spaceId, durationMinutes: input.durationMinutes } });
        return inserted;
      });
    } catch (error) {
      if (!(error instanceof RateLimited)) throw error;
      // Own transaction (the request rolled back); a failing audit still refuses, with an alert.
      await auditOrAlert(this.audit, { type: 'space-grant.limit-hit', tenantId: p.tenantId, actor: p.memberId, target: input.spaceId, after: { spaceId: input.spaceId, limit: GRANT_REQUEST_DAILY_LIMIT } }, this.log);
      throw new DomainError('rate-limited', `同一空间 24 小时内至多申请 ${GRANT_REQUEST_DAILY_LIMIT} 次`, { publicCode: 'grant-rate-limited' });
    }
    this.notify(p.tenantId, row.spaceId, row.memberId);
    return this.view(p, row);
  }

  /** AC8: only an owner of the target space; anyone else (tenant admins included) gets 404. */
  async decide(p: Principal, id: string, input: { action: 'approve' | 'reject'; roles?: string[] }): Promise<SpaceGrantView> {
    const row = await this.store.get(p.tenantId, id);
    if (row === undefined || !can(p, 'space-grant.decide', { spaceId: row.spaceId }) || row.memberId === p.memberId) throw new DomainError('not-found', '申请不存在');
    if (row.status !== 'pending') throw new DomainError('conflict', '该申请已处理');
    let roles: string[] | null = null;
    if (input.action === 'approve') {
      const space = await this.activeSpace(p.tenantId, row.spaceId);
      if (space === undefined) throw new DomainError('conflict', '空间已停用');
      const grantable = grantableRolesOf(space.config.toolAllowlist);
      const asked = [...new Set(input.roles ?? [])];
      if (asked.length < 1 || asked.length > MAX_GRANT_ROLES || asked.length !== (input.roles ?? []).length) throw new DomainError('invalid', '批准须给出 1–8 个不重复的角色');
      if (!asked.every((r) => grantable.includes(r))) throw new DomainError('invalid', '只能授予本空间工具白名单中的业务角色（不含空间负责人与开发者）');
      roles = asked;
    } else if (input.roles !== undefined) {
      throw new DomainError('invalid', '拒绝时不能给出角色');
    }
    const updated = await this.tx.inTenant(p.tenantId, async () => {
      const u = await this.store.decide(p.tenantId, id, p.memberId, input.action, roles);
      if (u === undefined) {
        const now = await this.store.get(p.tenantId, id);
        if (now === undefined) throw new DomainError('not-found', '申请不存在');
        if (now.status !== 'pending') throw new DomainError('conflict', '该申请已处理');
        if (now.requestExpired) throw new DomainError('conflict', '该申请已过期');
        throw new DomainError('conflict', '申请人已是该空间成员，或你已不是该空间负责人');
      }
      if (input.action === 'approve') {
        await this.audit.record({ type: 'space-grant.approved', tenantId: p.tenantId, actor: p.memberId, target: id, after: { spaceId: u.spaceId, memberId: u.memberId, roles, startsAt: u.startsAt?.toISOString(), expiresAt: u.expiresAt?.toISOString() } });
      } else {
        await this.audit.record({ type: 'space-grant.rejected', tenantId: p.tenantId, actor: p.memberId, target: id, after: { spaceId: u.spaceId, memberId: u.memberId } });
      }
      return u;
    });
    this.notify(p.tenantId, updated.spaceId, updated.memberId);
    return this.view(p, updated);
  }

  /**
   * AC10. The requester withdraws (pending) or relinquishes (approved): always takes effect, audit in a savepoint
   * (ADR-0016 as amended by ADR-0022). An owner of the space or a tenant admin revokes (approved): general rule, an
   * audit failure rolls everything back (503). Anyone else: 404. Only sessions whose credentials this call revoked close.
   */
  async revoke(p: Principal, id: string): Promise<void> {
    const row = await this.store.get(p.tenantId, id);
    if (row === undefined) throw new DomainError('not-found', '授权不存在');
    let sessionIds: string[] = [];
    if (row.memberId === p.memberId) {
      if (row.status !== 'pending' && row.status !== 'approved') throw new DomainError('conflict', '该授权已结束');
      const endReason = row.status === 'pending' ? 'withdrawn' : 'relinquished';
      sessionIds = await this.tx.inTenant(p.tenantId, async () => {
        const ended = await this.store.end(p.tenantId, id, [row.status], endReason, p.memberId);
        if (ended === undefined) throw new DomainError('conflict', '该授权状态已变化，请刷新后重试');
        const revoked = endReason === 'relinquished' ? await this.credentials.revokeForMemberSpace(p.tenantId, ended.memberId, ended.spaceId) : [];
        await auditOrAlert(this.audit, { type: 'space-grant.withdrawn', tenantId: p.tenantId, actor: p.memberId, target: id, after: { spaceId: row.spaceId, endReason } }, this.log);
        return revoked;
      });
    } else if (can(p, 'space-grant.revoke-any', { spaceId: row.spaceId })) {
      if (row.status !== 'approved') throw new DomainError('conflict', row.status === 'pending' ? '待处理的申请请用"拒绝"处理' : '该授权已结束');
      const by = can(p, 'space-grant.decide', { spaceId: row.spaceId }) ? 'owner' : 'admin';
      sessionIds = await this.tx.inTenant(p.tenantId, async () => {
        const ended = await this.store.end(p.tenantId, id, ['approved'], 'revoked', p.memberId);
        if (ended === undefined) throw new DomainError('conflict', '该授权已结束');
        const revoked = await this.credentials.revokeForMemberSpace(p.tenantId, ended.memberId, ended.spaceId);
        await this.audit.record({ type: 'space-grant.revoked', tenantId: p.tenantId, actor: p.memberId, target: id, after: { spaceId: row.spaceId, memberId: row.memberId, by } });
        return revoked;
      });
    } else {
      throw new DomainError('not-found', '授权不存在');
    }
    if (sessionIds.length > 0) await this.sessions.closeSessions(p.tenantId, sessionIds, 'grant-ended');
    this.notify(p.tenantId, row.spaceId, row.memberId);
  }

  async list(p: Principal, view: 'mine' | 'managed', status?: SpaceGrantStatus): Promise<SpaceGrantView[]> {
    if (view === 'mine') return Promise.all((await this.store.listForMember(p.tenantId, p.memberId, status)).map((r) => this.view(p, r)));
    const owned = [...p.spaceRoles.keys()].filter((s) => can(p, 'space-grant.decide', { spaceId: s }));
    // Spec 048 (M1, security L5): "all" exactly when space-grant.revoke-any holds without a space — the tenant admin
    // role only (a platform role never implies it); owners see the spaces they own.
    const all = can(p, 'space-grant.revoke-any', {});
    if (!all && owned.length === 0) return [];
    const rows = await this.store.listManaged(p.tenantId, all ? 'all' : owned, status);
    const grantable = new Map<string, string[]>();
    const out: SpaceGrantView[] = [];
    for (const r of rows) {
      let roles: string[] | undefined;
      if (r.status === 'pending' && !r.requestExpired && can(p, 'space-grant.decide', { spaceId: r.spaceId })) {
        if (!grantable.has(r.spaceId)) grantable.set(r.spaceId, grantableRolesOf((await this.activeSpace(p.tenantId, r.spaceId))?.config.toolAllowlist ?? {}));
        roles = grantable.get(r.spaceId);
      }
      out.push(this.view(p, r, roles));
    }
    return out;
  }

  grantableSpaces(p: Principal): Promise<{ id: string; name: string }[]> {
    return this.store.grantableSpaces(p.tenantId, p.memberId);
  }

  private view(p: Principal, r: SpaceGrantRecord, grantableRoles?: string[]): SpaceGrantView {
    const { reason, requestExpired: _e, tenantId: _t, decidedBy: _d, ...rest } = r;
    return { ...rest, reason: can(p, 'space-grant.read-reason', { spaceId: r.spaceId, ownerMemberId: r.memberId }) ? reason : null, ...(grantableRoles !== undefined ? { grantableRoles } : {}) };
  }

  /** Every 60 s (server): one transaction per item, exception path; a failing item is alerted and retried next round. */
  async sweep(limit = 200): Promise<number> {
    if (this.sweepSource === undefined) return 0;
    let done = 0;
    for (const item of await this.sweepSource.toExpire(limit)) {
      try {
        const result = await this.tx.inTenant(item.tenantId, async () => {
          const ended = await this.store.end(item.tenantId, item.id, [item.kind === 'expired' ? 'approved' : 'pending'], item.kind, null);
          if (ended === undefined) return undefined;
          const revoked = item.kind === 'expired' ? await this.credentials.revokeForMemberSpace(item.tenantId, ended.memberId, ended.spaceId) : [];
          await auditOrAlert(this.audit, { type: item.kind === 'expired' ? 'space-grant.expired' : 'space-grant.request-expired', tenantId: item.tenantId, actor: 'system', target: item.id, after: { spaceId: ended.spaceId, memberId: ended.memberId } }, this.log);
          return { ...ended, revoked };
        });
        if (result === undefined) continue;
        if (result.revoked.length > 0) await this.sessions.closeSessions(item.tenantId, result.revoked, 'grant-ended');
        this.notify(item.tenantId, result.spaceId, result.memberId);
        done++;
      } catch (error) {
        this.log({ level: 'alert', event: 'space-grant.sweep-failed', tenantId: item.tenantId, grantId: item.id, error: String(error) });
      }
    }
    return done;
  }
}
