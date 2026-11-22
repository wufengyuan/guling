// Spec 017 repositories: temporary grants, break-glass access, to-do recipients, auditor directory. Every time is
// produced by SQL now() (the application never passes one). Parameterised SQL only; tenant data under RLS.
import { randomUUID } from 'node:crypto';
import type {
  AuditEntryDto,
  AuditorDirectory,
  BreakGlassEndReason,
  BreakGlassListFilter,
  BreakGlassRecord,
  BreakGlassReportRow,
  BreakGlassStore,
  BreakGlassSweepSource,
  GrantSweepSource,
  ReviewOutcome,
  SpaceGrantEndReason,
  SpaceGrantRecord,
  SpaceGrantStatus,
  SpaceGrantStore,
  TodoRecipients,
} from '@guling/core';
import { COLUMNS, rowKeys } from '@guling/core';
import type { ColumnCrypto } from './envelope.ts';
import type { Database } from './pool.ts';

interface GrantRow {
  id: string;
  tenant_id: string;
  space_id: string;
  space_name: string;
  member_id: string;
  login: string;
  display_name: string;
  reason: string;
  reason_enc?: Buffer | null;
  duration_minutes: number;
  status: SpaceGrantStatus;
  end_reason: SpaceGrantEndReason | null;
  roles: string[] | null;
  requested_at: Date;
  request_expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  starts_at: Date | null;
  expires_at: Date | null;
  ended_at: Date | null;
  request_expired: boolean;
}

const GRANT_SELECT_TEMPLATE = `select g.id, g.tenant_id, g.space_id, s.name as space_name, g.member_id, m.login, m.display_name, @REASON@, g.reason_enc, g.duration_minutes,
    g.status, g.end_reason, g.roles, g.requested_at, g.request_expires_at, g.decided_by, g.decided_at, g.starts_at, g.expires_at, g.ended_at,
    (g.status = 'pending' and g.request_expires_at <= now()) as request_expired
  from space_grants g
  join spaces s on s.tenant_id = g.tenant_id and s.id = g.space_id
  join members m on m.tenant_id = g.tenant_id and m.id = g.member_id`;

const toGrant = (r: GrantRow): SpaceGrantRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  spaceId: r.space_id,
  spaceName: r.space_name,
  memberId: r.member_id,
  memberLogin: r.login,
  memberDisplayName: r.display_name,
  reason: r.reason,
  durationMinutes: r.duration_minutes,
  status: r.status,
  endReason: r.end_reason,
  roles: r.roles,
  requestedAt: r.requested_at,
  requestExpiresAt: r.request_expires_at,
  decidedBy: r.decided_by,
  decidedAt: r.decided_at,
  startsAt: r.starts_at,
  expiresAt: r.expires_at,
  endedAt: r.ended_at,
  requestExpired: r.request_expired,
});

export class PgSpaceGrantStore implements SpaceGrantStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto;
  constructor(db: Database, crypto: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }
  private get select(): string {
    return GRANT_SELECT_TEMPLATE.replace('@REASON@', this.crypto.plain('reason', 'text', 'g'));
  }

  /** Tenant-scoped key, row key = grant id; one failure fails the whole list (no partial results). */
  private async toRecords(rows: GrantRow[]): Promise<SpaceGrantRecord[]> {
    return Promise.all(rows.map(async (r) => toGrant({ ...r, reason: (await this.crypto.open<string>(r.tenant_id, COLUMNS.grantReason, rowKeys.id(r.id), null, r.reason_enc, r.reason)) ?? '' })));
  }

  async lockAndCountRecent(tenantId: string, spaceId: string, memberId: string): Promise<number> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, async (tx) => {
      // Held until the enclosing transaction ends: concurrent requests of one member for one space are serialised.
      await tx.query("select pg_advisory_xact_lock(hashtextextended('space-grant-request:' || $1 || ':' || $2 || ':' || $3, 0))", [tenantId, spaceId, memberId]);
      return tx.query<{ n: number }>("select count(*)::int as n from space_grants where tenant_id = $1 and space_id = $2 and member_id = $3 and requested_at > now() - interval '24 hours'", [tenantId, spaceId, memberId]);
    });
    return rows[0]!.n;
  }

  async insert(tenantId: string, g: { spaceId: string; memberId: string; reason: string; durationMinutes: number }): Promise<SpaceGrantRecord | 'exists'> {
    await this.crypto?.ready();
    // The id is generated here (spec 020: it is the row key bound into the ciphertext).
    const id = randomUUID();
    const enc = await this.crypto.seal1(tenantId, COLUMNS.grantReason, rowKeys.id(id), null, g.reason);
    try {
      await this.db.withTenant(tenantId, (tx) =>
        tx.query('insert into space_grants (id, tenant_id, space_id, member_id, reason_enc, duration_minutes) values ($1, $2, $3, $4, $5, $6)', [id, tenantId, g.spaceId, g.memberId, enc, g.durationMinutes]),
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return 'exists';
      throw error;
    }
    return (await this.get(tenantId, id))!;
  }

  async get(tenantId: string, id: string): Promise<SpaceGrantRecord | undefined> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<GrantRow>(`${this.select} where g.id = $1`, [id]));
    return rows[0] && (await this.toRecords([rows[0]]))[0];
  }

  async listForMember(tenantId: string, memberId: string, status?: SpaceGrantStatus): Promise<SpaceGrantRecord[]> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<GrantRow>(`${this.select} where g.member_id = $1 and ($2::text is null or g.status = $2) order by g.requested_at desc limit 200`, [memberId, status ?? null]),
    );
    return this.toRecords(rows);
  }

  async listManaged(tenantId: string, spaceIds: readonly string[] | 'all', status?: SpaceGrantStatus): Promise<SpaceGrantRecord[]> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<GrantRow>(`${this.select} where ($1::uuid[] is null or g.space_id = any($1::uuid[])) and ($2::text is null or g.status = $2) order by g.requested_at desc limit 200`, [
        spaceIds === 'all' ? null : [...spaceIds],
        status ?? null,
      ]),
    );
    return this.toRecords(rows);
  }

  async decide(tenantId: string, id: string, deciderId: string, action: 'approve' | 'reject', roles: readonly string[] | null): Promise<SpaceGrantRecord | undefined> {
    await this.crypto?.ready();
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update space_grants g set
           status = case when $4 = 'approve' then 'approved' else 'rejected' end,
           roles = case when $4 = 'approve' then $5::text[] else null end,
           decided_by = $3, decided_at = now(),
           starts_at = case when $4 = 'approve' then now() end,
           expires_at = case when $4 = 'approve' then now() + make_interval(mins => g.duration_minutes) end
         where g.tenant_id = $1 and g.id = $2 and g.status = 'pending' and g.request_expires_at > now() and g.member_id <> $3
           and exists (select 1 from spaces s where s.tenant_id = g.tenant_id and s.id = g.space_id and s.status = 'active')
           and exists (select 1 from space_members o join members om on om.tenant_id = o.tenant_id and om.id = o.member_id
                       where o.tenant_id = g.tenant_id and o.space_id = g.space_id and o.member_id = $3 and 'space_owner' = any(o.roles) and om.status = 'active')
           and not exists (select 1 from space_members a where a.tenant_id = g.tenant_id and a.space_id = g.space_id and a.member_id = g.member_id)`,
        [tenantId, id, deciderId, action, roles === null ? null : [...roles]],
      ),
    );
    if ((rowCount ?? 0) === 0) return undefined;
    return this.get(tenantId, id);
  }

  async end(tenantId: string, id: string, from: readonly SpaceGrantStatus[], endReason: SpaceGrantEndReason, endedBy: string | null): Promise<{ memberId: string; spaceId: string } | undefined> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ member_id: string; space_id: string }>(
        `update space_grants set status = 'ended', end_reason = $4, ended_at = now(), ended_by = $5
          where tenant_id = $1 and id = $2 and status = any($3::text[])
            and ($4 <> 'expired' or expires_at <= now())
            and ($4 <> 'request-expired' or request_expires_at <= now())
          returning member_id, space_id`,
        [tenantId, id, [...from], endReason, endedBy],
      ),
    );
    return rows[0] && { memberId: rows[0].member_id, spaceId: rows[0].space_id };
  }

  async endActiveFor(tenantId: string, spaceId: string, memberId: string, endReason: 'superseded', endedBy: string): Promise<{ id: string }[]> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string }>(
        `update space_grants set status = 'ended', end_reason = $4, ended_at = now(), ended_by = $5
          where tenant_id = $1 and space_id = $2 and member_id = $3 and status in ('pending', 'approved') returning id`,
        [tenantId, spaceId, memberId, endReason, endedBy],
      ),
    );
    return rows;
  }

  async grantableSpaces(tenantId: string, memberId: string): Promise<{ id: string; name: string }[]> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string; name: string }>(
        `select s.id, s.name from spaces s
          where s.status = 'active' and (s.config -> 'grantRequestsAllowed') = 'true'::jsonb
            and not exists (select 1 from space_members a where a.tenant_id = s.tenant_id and a.space_id = s.id and a.member_id = $1)
            and exists (select 1 from space_members o join members om on om.tenant_id = o.tenant_id and om.id = o.member_id
                        where o.tenant_id = s.tenant_id and o.space_id = s.id and 'space_owner' = any(o.roles) and om.status = 'active' and o.member_id <> $1)
          order by s.name`,
        [memberId],
      ),
    );
    return rows;
  }
}

export class PgGrantSweepSource implements GrantSweepSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async toExpire(limit: number): Promise<{ tenantId: string; id: string; kind: 'expired' | 'request-expired' }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string; kind: 'expired' | 'request-expired' }>('select tenant_id, id, kind from ops_space_grants_to_expire($1)', [limit]));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id, kind: r.kind }));
  }
}

interface BreakGlassRow {
  id: string;
  tenant_id: string;
  session_id: string;
  space_id: string;
  member_id: string;
  reason: string;
  minutes: number;
  cap_set_by_self: boolean;
  started_at: Date;
  expires_at: Date;
  ended_at: Date | null;
  end_reason: BreakGlassEndReason | null;
  review_status: BreakGlassRecord['reviewStatus'];
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  reason_enc?: Buffer | null;
  review_note_enc?: Buffer | null;
  active: boolean;
}
interface ReportRow extends BreakGlassRow {
  space_name: string;
  login: string;
  display_name: string;
  reviewer_since: Date | null;
  recent_count: number;
  limit_hits: number;
}

const BG_COLS_TEMPLATE = `bg.id, bg.tenant_id, bg.session_id, bg.space_id, bg.member_id, @REASON@, bg.reason_enc, bg.minutes, bg.cap_set_by_self, bg.started_at, bg.expires_at,
  bg.ended_at, bg.end_reason, bg.review_status, bg.reviewed_by, bg.reviewed_at, @NOTE@, bg.review_note_enc, (bg.ended_at is null and bg.expires_at > now()) as active`;

const toBreakGlass = (r: BreakGlassRow): BreakGlassRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  sessionId: r.session_id,
  spaceId: r.space_id,
  memberId: r.member_id,
  reason: r.reason,
  minutes: r.minutes,
  capSetBySelf: r.cap_set_by_self,
  startedAt: r.started_at,
  expiresAt: r.expires_at,
  endedAt: r.ended_at,
  endReason: r.end_reason,
  reviewStatus: r.review_status,
  reviewedBy: r.reviewed_by,
  reviewedAt: r.reviewed_at,
  reviewNote: r.review_note,
  active: r.active,
});

const RECENT_AUDITOR_MS = 7 * 24 * 3600_000;

/**
 * Report rows (spec 017 AC16): the reviewer's most recent auditor grant comes from the `member.created` /
 * `member.tenant-roles` audit events; counts are over the last 24 hours (database time).
 */
const REPORT_SELECT_TEMPLATE = `select @BG_COLS@, s.name as space_name, m.login, m.display_name, ra.since as reviewer_since, rc.n as recent_count, lh.n as limit_hits
  from break_glass bg
  join spaces s on s.tenant_id = bg.tenant_id and s.id = bg.space_id
  join members m on m.tenant_id = bg.tenant_id and m.id = bg.member_id
  left join lateral (
    select max(e.created_at) as since from audit_events e
     where bg.reviewed_by is not null and e.tenant_id = bg.tenant_id and e.target = bg.reviewed_by::text and e.created_at <= coalesce(bg.reviewed_at, now())
       and ((e.type = 'member.tenant-roles' and (e.payload::jsonb -> 'after') ? 'auditor')
         or (e.type = 'member.created' and (e.payload::jsonb -> 'after' -> 'tenantRoles') ? 'auditor'))) ra on true
  left join lateral (
    select count(*)::int as n from break_glass b2
     where b2.tenant_id = bg.tenant_id and b2.member_id = bg.member_id and b2.space_id = bg.space_id and b2.started_at > now() - interval '24 hours') rc on true
  left join lateral (
    select count(*)::int as n from audit_events e
     where e.tenant_id = bg.tenant_id and e.type = 'break-glass.limit-hit' and e.actor = bg.member_id::text and e.created_at > now() - interval '24 hours'
       and (e.payload::jsonb -> 'after' ->> 'spaceId') = bg.space_id::text) lh on true`;

const toReport = (r: ReportRow): BreakGlassReportRow => ({
  ...toBreakGlass(r),
  spaceName: r.space_name,
  memberLogin: r.login,
  memberDisplayName: r.display_name,
  overdue: r.ended_at !== null && r.review_status === 'pending',
  reviewerAuditorSince: r.reviewer_since,
  reviewerRecentAuditor: r.reviewer_since !== null && r.reviewed_at !== null && r.reviewed_at.getTime() - r.reviewer_since.getTime() <= RECENT_AUDITOR_MS,
  recentCount: r.recent_count,
  limitHits: r.limit_hits,
});

export class PgBreakGlassStore implements BreakGlassStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto | undefined;
  /** `crypto` is absent in the data plane, which never reads or writes the reason columns (grants, spec 019 AC9). */
  constructor(db: Database, crypto?: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }
  private get cols(): string {
    const c = this.crypto;
    return BG_COLS_TEMPLATE.replace('@REASON@', c ? c.plain('reason', 'text', 'bg') : 'null::text as reason').replace('@NOTE@', c ? c.plain('review_note', 'text', 'bg') : 'null::text as review_note');
  }
  private get reportSelect(): string {
    return REPORT_SELECT_TEMPLATE.replace('@BG_COLS@', this.cols);
  }

  private need(): ColumnCrypto {
    if (this.crypto === undefined) throw new Error('break glass: no column crypto in this process');
    return this.crypto;
  }

  /** Session-scoped keys, row key = break-glass id. */
  private async fill<R extends BreakGlassRow>(r: R): Promise<R> {
    const c = this.need();
    const k = rowKeys.id(r.id);
    const [reason, note] = await Promise.all([
      c.open<string>(r.tenant_id, COLUMNS.breakGlassReason, k, r.session_id, r.reason_enc, r.reason),
      c.open<string>(r.tenant_id, COLUMNS.breakGlassReview, k, r.session_id, r.review_note_enc, r.review_note),
    ]);
    return { ...r, reason: reason ?? '', review_note: note };
  }

  async lockMembership(tenantId: string, spaceId: string, memberId: string): Promise<boolean> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query('select 1 from space_members where tenant_id = $1 and space_id = $2 and member_id = $3 for update', [tenantId, spaceId, memberId]));
    return rows.length > 0;
  }

  async endStale(tenantId: string, sessionId: string, cap: number): Promise<{ id: string; reason: BreakGlassEndReason }[]> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string; end_reason: BreakGlassEndReason }>(
        `update break_glass set ended_at = now(),
           end_reason = case when expires_at <= now() then 'expired' when $3::int = 0 then 'disabled' else 'cap-lowered' end
          where tenant_id = $1 and session_id = $2 and ended_at is null
            and (expires_at <= now() or $3::int = 0 or extract(epoch from now() - started_at) >= 60 * $3::int)
          returning id, end_reason`,
        [tenantId, sessionId, cap],
      ),
    );
    return rows.map((r) => ({ id: r.id, reason: r.end_reason }));
  }

  async countRecent(tenantId: string, memberId: string, spaceId: string): Promise<number> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ n: number }>("select count(*)::int as n from break_glass where tenant_id = $1 and member_id = $2 and space_id = $3 and started_at > now() - interval '24 hours'", [tenantId, memberId, spaceId]),
    );
    return rows[0]!.n;
  }

  async capSetBySelf(tenantId: string, spaceId: string, memberId: string): Promise<boolean> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ yes: boolean }>(
        `select exists (select 1 from audit_events e
           where e.tenant_id = $1 and e.type = 'space.config' and e.target = $2::text and e.actor = $3::text and e.created_at > now() - interval '24 hours'
             and (e.payload::jsonb -> 'after' -> 'changedKeys') ? 'breakGlassMaxMinutes') as yes`,
        [tenantId, spaceId, memberId],
      ),
    );
    return rows[0]!.yes;
  }

  async insert(tenantId: string, r: { sessionId: string; spaceId: string; memberId: string; reason: string; minutes: number; capSetBySelf: boolean }): Promise<{ id: string; expiresAt: Date }> {
    await this.crypto?.ready();
    const id = randomUUID();
    const enc = await this.need().seal1(tenantId, COLUMNS.breakGlassReason, rowKeys.id(id), r.sessionId, r.reason);
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string; expires_at: Date }>(
        `insert into break_glass (id, tenant_id, session_id, space_id, member_id, reason_enc, minutes, cap_set_by_self, expires_at)
         values ($8, $1, $2, $3, $4, $5, $6, $7, now() + make_interval(mins => $6)) returning id, expires_at`,
        [tenantId, r.sessionId, r.spaceId, r.memberId, enc, r.minutes, r.capSetBySelf, id],
      ),
    );
    return { id: rows[0]!.id, expiresAt: rows[0]!.expires_at };
  }

  async activeFor(tenantId: string, sessionId: string): Promise<{ id: string; minutes: number; elapsedSeconds: number } | undefined> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string; minutes: number; elapsed: number }>(
        'select id, minutes, extract(epoch from now() - started_at)::float8 as elapsed from break_glass where tenant_id = $1 and session_id = $2 and ended_at is null and expires_at > now() limit 1',
        [tenantId, sessionId],
      ),
    );
    const r = rows[0];
    return r && { id: r.id, minutes: r.minutes, elapsedSeconds: r.elapsed };
  }

  async endForSession(tenantId: string, sessionId: string, reason: BreakGlassEndReason): Promise<{ id: string; reason: BreakGlassEndReason } | undefined> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string; end_reason: BreakGlassEndReason }>(
        `update break_glass set ended_at = now(), end_reason = case when expires_at <= now() then 'expired' else $3 end
          where tenant_id = $1 and session_id = $2 and ended_at is null returning id, end_reason`,
        [tenantId, sessionId, reason],
      ),
    );
    return rows[0] && { id: rows[0].id, reason: rows[0].end_reason };
  }

  async endIfDue(tenantId: string, id: string): Promise<{ sessionId: string; reason: BreakGlassEndReason } | undefined> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string; end_reason: BreakGlassEndReason }>(
        `update break_glass bg set ended_at = now(),
           end_reason = case when bg.expires_at <= now() then 'expired'
                             when ss.status not in ('starting', 'active') then 'session-closed'
                             when break_glass_cap(s.config) = 0 then 'disabled'
                             else 'cap-lowered' end
          from spaces s, sessions ss
          where bg.tenant_id = $1 and bg.id = $2 and bg.ended_at is null
            and s.tenant_id = bg.tenant_id and s.id = bg.space_id and ss.tenant_id = bg.tenant_id and ss.id = bg.session_id
            and (bg.expires_at <= now() or break_glass_cap(s.config) = 0 or extract(epoch from now() - bg.started_at) >= 60 * break_glass_cap(s.config)
                 or ss.status not in ('starting', 'active'))
          returning bg.session_id, bg.end_reason`,
        [tenantId, id],
      ),
    );
    const r = rows[0];
    return r && { sessionId: r.session_id, reason: r.end_reason };
  }

  async get(tenantId: string, id: string): Promise<BreakGlassRecord | undefined> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<BreakGlassRow>(`select ${this.cols} from break_glass bg where bg.tenant_id = $1 and bg.id = $2`, [tenantId, id]));
    return rows[0] && toBreakGlass(await this.fill(rows[0]));
  }

  async list(tenantId: string, f: BreakGlassListFilter): Promise<BreakGlassReportRow[]> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ReportRow>(
        `${this.reportSelect}
          where bg.tenant_id = $1 and ($2::uuid[] is null or bg.space_id = any($2::uuid[])) and ($3 = 'all' or bg.review_status = 'pending')
            and ($4::timestamptz is null or bg.started_at < $4)
          order by bg.started_at desc limit $5`,
        [tenantId, f.spaceIds === 'all' ? null : [...f.spaceIds], f.review, f.before ?? null, f.limit],
      ),
    );
    return Promise.all(rows.map(async (r) => toReport(await this.fill(r))));
  }

  async report(tenantId: string, id: string): Promise<BreakGlassReportRow | undefined> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<ReportRow>(`${this.reportSelect} where bg.tenant_id = $1 and bg.id = $2`, [tenantId, id]));
    return rows[0] && toReport(await this.fill(rows[0]));
  }

  /** The note is written once (M7): only while neither its plaintext nor its ciphertext is set. */
  async review(tenantId: string, id: string, reviewerId: string, outcome: ReviewOutcome, note: string | null): Promise<boolean> {
    await this.crypto?.ready();
    let enc: Buffer | null = null;
    if (note !== null) {
      const { rows: s } = await this.db.withTenant(tenantId, (tx) => tx.query<{ session_id: string }>('select session_id from break_glass where tenant_id = $1 and id = $2', [tenantId, id]));
      if (s[0] === undefined) return false;
      enc = await this.need().seal1(tenantId, COLUMNS.breakGlassReview, rowKeys.id(id), s[0].session_id, note);
    }
    const noteEmpty = this.need().legacy ? ' and bg.review_note is null' : '';
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update break_glass bg set review_status = $4, reviewed_by = $3, reviewed_at = now(), review_note_enc = $5
          where bg.tenant_id = $1 and bg.id = $2 and bg.review_status = 'pending' and bg.ended_at is not null and bg.member_id <> $3 and bg.review_note_enc is null${noteEmpty}
            and exists (select 1 from members r where r.tenant_id = bg.tenant_id and r.id = $3 and r.status = 'active' and 'auditor' = any(r.tenant_roles))
            and not exists (select 1 from space_members o where o.tenant_id = bg.tenant_id and o.space_id = bg.space_id and o.member_id = $3 and 'space_owner' = any(o.roles))`,
        [tenantId, id, reviewerId, outcome, enc],
      ),
    );
    return (rowCount ?? 0) > 0;
  }

  async sessionAudit(tenantId: string, id: string): Promise<AuditEntryDto[]> {
    await this.crypto?.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ seq: string; created_at: Date; type: string; actor: string; target: string; payload: string }>(
        `with s as (
           select b.session_id::text as sid, min(b.started_at) as first from break_glass b
            where b.tenant_id = $1 and b.session_id = (select x.session_id from break_glass x where x.tenant_id = $1 and x.id = $2)
            group by b.session_id)
         select e.seq::text, e.created_at, e.type, e.actor, e.target, e.payload from audit_events e, s
          where e.tenant_id = $1 and e.created_at >= s.first
            and ((e.type in ('tool.called', 'handle.revealed') and e.target = s.sid) or (starts_with(e.type, 'tool.write-') and (e.payload::jsonb -> 'after' ->> 'sessionId') = s.sid))
          order by e.seq limit 1000`,
        [tenantId, id],
      ),
    );
    return rows.map((r) => ({ seq: Number(r.seq), at: r.created_at.toISOString(), type: r.type, actor: r.actor, target: r.target, payload: r.payload }));
  }
}

export class PgBreakGlassSweepSource implements BreakGlassSweepSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async toEnd(limit: number): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string }>('select tenant_id, id from ops_break_glass_to_end($1)', [limit]));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id }));
  }
}

/** Recipients of to-do signals and the auditor count (spec 017 AC11/AC17). */
export class PgAccessDirectory implements TodoRecipients, AuditorDirectory {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async spaceOwners(tenantId: string, spaceId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string }>(
        "select m.id from space_members sm join members m on m.tenant_id = sm.tenant_id and m.id = sm.member_id where sm.space_id = $1 and 'space_owner' = any(sm.roles) and m.status = 'active'",
        [spaceId],
      ),
    );
    return rows.map((r) => r.id);
  }
  async auditors(tenantId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string }>("select id from members where status = 'active' and 'auditor' = any(tenant_roles)"));
    return rows.map((r) => r.id);
  }
  async countActiveAuditors(tenantId: string, excludingMemberId?: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ n: number }>("select count(*)::int as n from members where status = 'active' and 'auditor' = any(tenant_roles) and ($1::uuid is null or id <> $1)", [excludingMemberId ?? null]),
    );
    return rows[0]!.n;
  }
}
