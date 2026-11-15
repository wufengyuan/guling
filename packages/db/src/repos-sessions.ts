// PostgreSQL implementations of the runtime/session ports (spec 003). RLS applies to every tenant-scoped call.
import type { ApprovalRecord, ApprovalStatus, ApprovalStore, ApprovalSweepSource, EventStore, InstanceRecord, InstanceStatus, InstanceStore, InstructionScope, InstructionStore, NewApproval, SessionRecord, SessionStatus, SessionStore, SessionSweepSource, StoredEvent } from '@guling/core';
import type { Database } from './pool.ts';

interface InstanceRow {
  id: string;
  tenant_id: string;
  route_key: string;
  kernel_version: string;
  dialect: string;
  host: string;
  status: InstanceStatus;
  active_sessions: number;
  restarts: number;
}
const toInstance = (r: InstanceRow): InstanceRecord => ({ id: r.id, tenantId: r.tenant_id, routeKey: r.route_key, kernelVersion: r.kernel_version, dialect: r.dialect, host: r.host, status: r.status, activeSessions: r.active_sessions, restarts: r.restarts });

export class PgInstanceStore implements InstanceStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(r: InstanceRecord): Promise<void> {
    await this.db.withTenant(r.tenantId, (tx) =>
      tx.query('insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status, active_sessions, restarts) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
        r.id,
        r.tenantId,
        r.routeKey,
        r.kernelVersion,
        r.dialect,
        r.host,
        r.status,
        r.activeSessions,
        r.restarts,
      ]),
    );
  }
  /** The Transit key version of the instance's model credential (spec 019 AC6; `secrets:retire` checks it). */
  async setModelKeyVersion(tenantId: string, id: string, version: number): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set model_key_version = $2 where id = $1', [id, version]));
  }
  async setStatus(tenantId: string, id: string, status: InstanceStatus): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set status = $2, updated_at = now() where id = $1', [id, status]));
  }
  async setSessions(tenantId: string, id: string, n: number): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set active_sessions = $2, updated_at = now() where id = $1', [id, n]));
  }
  async setRestarts(tenantId: string, id: string, n: number): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set restarts = $2, updated_at = now() where id = $1', [id, n]));
  }
  async list(tenantId: string): Promise<InstanceRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<InstanceRow>('select * from kernel_instances order by started_at desc limit 200'));
    return rows.map(toInstance);
  }
  async liveAcrossTenants(): Promise<{ tenantId: string; id: string; host: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string; host: string }>('select tenant_id, id, host from ops_live_instances()'));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id, host: r.host }));
  }
}

export class PgSessionSweepSource implements SessionSweepSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async toClose(limit: number): Promise<{ tenantId: string; id: string; reason: 'expired' | 'access-ended' }[]> {
    const { rows } = await this.db.withPlatform((tx) =>
      tx.query<{ tenant_id: string; id: string; reason: 'expired' | 'access-ended' }>('select tenant_id, id, reason from ops_sessions_to_close($1)', [limit]),
    );
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id, reason: r.reason }));
  }
}

interface SessionRow {
  id: string;
  tenant_id: string;
  space_id: string;
  member_id: string;
  instance_id: string;
  kernel_session_id: string | null;
  purpose: SessionRecord['purpose'];
  preset: string | null;
  status: SessionStatus;
  title: string | null;
  created_at: Date;
  expires_at: Date;
  bg_id?: string | null;
  bg_expires_at?: Date | null;
  bg_used?: boolean;
}
const SESSION_COLS = 'id, tenant_id, space_id, member_id, instance_id, kernel_session_id, purpose, preset, status, title, created_at, expires_at';
const toSession = (r: SessionRow): SessionRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  spaceId: r.space_id,
  memberId: r.member_id,
  instanceId: r.instance_id,
  kernelSessionId: r.kernel_session_id,
  purpose: r.purpose,
  preset: r.preset,
  status: r.status,
  title: r.title,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  ...(r.bg_used === undefined ? {} : { breakGlass: r.bg_id ? { id: r.bg_id, expiresAt: r.bg_expires_at! } : null, breakGlassUsed: r.bg_used === true }),
});
/** Session columns plus its break-glass state (spec 017 AC15), for the reads that build the Session DTO. */
const SESSION_BG_SELECT = `select ${SESSION_COLS.split(', ').map((c) => `ss.${c}`).join(', ')},
  bg.id as bg_id, bg.expires_at as bg_expires_at,
  exists (select 1 from break_glass u where u.tenant_id = ss.tenant_id and u.session_id = ss.id) as bg_used
  from sessions ss
  left join lateral (select b.id, b.expires_at from break_glass b where b.tenant_id = ss.tenant_id and b.session_id = ss.id and b.ended_at is null and b.expires_at > now() limit 1) bg on true`;

/**
 * The data plane's session read (spec 019 AC9): every column but the L3 title, which guling_dataplane cannot select.
 * The tool bus needs status, purpose, member and break-glass state only.
 */
export class PgDataPlaneSessionReader implements Pick<SessionStore, 'get'> {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async get(tenantId: string, id: string): Promise<SessionRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`${SESSION_BG_SELECT.replace('ss.title', 'null::text as title')} where ss.id = $1`, [id]));
    return rows[0] && toSession(rows[0]);
  }
}

export class PgSessionStore implements SessionStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(r: Omit<SessionRecord, 'createdAt' | 'expiresAt' | 'kernelSessionId' | 'status' | 'title'>): Promise<SessionRecord> {
    const { rows } = await this.db.withTenant(r.tenantId, (tx) =>
      tx.query<SessionRow>(`insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, preset) values ($1,$2,$3,$4,$5,$6,$7) returning ${SESSION_COLS}`, [
        r.id,
        r.tenantId,
        r.spaceId,
        r.memberId,
        r.instanceId,
        r.purpose,
        r.preset,
      ]),
    );
    return toSession(rows[0]!);
  }
  async activate(tenantId: string, id: string, kernelSessionId: string): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query("update sessions set kernel_session_id = $2, status = 'active', updated_at = now() where id = $1 and status = 'starting'", [id, kernelSessionId]),
    );
    return (rowCount ?? 0) > 0;
  }
  async setStatus(tenantId: string, id: string, status: SessionStatus, from?: SessionStatus[]): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        "update sessions set status = $2, updated_at = now() where id = $1 and ($3::text[] is null or status = any($3::text[]))",
        [id, status, from ?? null],
      ),
    );
    return (rowCount ?? 0) > 0;
  }
  async setTitle(tenantId: string, id: string, title: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update sessions set title = $2 where id = $1 and title is null', [id, title]));
  }
  async get(tenantId: string, id: string): Promise<SessionRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`${SESSION_BG_SELECT} where ss.id = $1`, [id]));
    return rows[0] && toSession(rows[0]);
  }
  async listByMember(tenantId: string, memberId: string): Promise<SessionRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`${SESSION_BG_SELECT} where ss.member_id = $1 order by ss.created_at desc limit 100`, [memberId]));
    return rows.map(toSession);
  }
  async activeOnInstance(tenantId: string, instanceId: string): Promise<SessionRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`select ${SESSION_COLS} from sessions where instance_id = $1 and status in ('starting', 'active')`, [instanceId]));
    return rows.map(toSession);
  }
}

export class PgEventStore implements EventStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  /** Callers serialise appends per session (EventLog); max(seq)+1 is then gap-free. */
  async append(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<StoredEvent> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ seq: string; created_at: Date }>(
        'insert into session_events (tenant_id, session_id, seq, type, payload) select $1, $2, coalesce(max(seq), 0) + 1, $3, $4 from session_events where session_id = $2 returning seq, created_at',
        [tenantId, sessionId, type, JSON.stringify(payload)],
      ),
    );
    return { seq: Number(rows[0]!.seq), type, payload, at: rows[0]!.created_at.toISOString() };
  }
  async after(tenantId: string, sessionId: string, seq: number, limit: number): Promise<StoredEvent[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ seq: string; type: string; payload: Record<string, unknown>; created_at: Date }>(
        'select seq, type, payload, created_at from session_events where session_id = $1 and seq > $2 order by seq limit $3',
        [sessionId, seq, limit],
      ),
    );
    return rows.map((r) => ({ seq: Number(r.seq), type: r.type, payload: r.payload, at: r.created_at.toISOString() }));
  }
}

export class PgInstructionStore implements InstructionStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async get(tenantId: string, scope: InstructionScope, scopeId: string): Promise<string | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ content: string }>('select content from instruction_texts where scope = $1 and scope_id = $2', [scope, scopeId]));
    return rows[0]?.content;
  }
  async put(tenantId: string, scope: InstructionScope, scopeId: string, content: string, updatedBy: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        'insert into instruction_texts (tenant_id, scope, scope_id, content, updated_by) values ($1,$2,$3,$4,$5) on conflict (tenant_id, scope, scope_id) do update set content = excluded.content, updated_by = excluded.updated_by, updated_at = now()',
        [tenantId, scope, scopeId, content, updatedBy],
      ),
    );
  }
}

interface ApprovalRow {
  id: string;
  tenant_id: string;
  session_id: string;
  space_id: string;
  member_id: string;
  kind: ApprovalRecord['kind'];
  title: string;
  question: string;
  options: string[];
  status: ApprovalStatus;
  answer: string | null;
  decided_by: string | null;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
}
const APPROVAL_COLS = 'id, tenant_id, session_id, space_id, member_id, kind, title, question, options, status, answer, decided_by, created_at, expires_at, decided_at';
const toApproval = (r: ApprovalRow): ApprovalRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  sessionId: r.session_id,
  spaceId: r.space_id,
  memberId: r.member_id,
  kind: r.kind,
  title: r.title,
  question: r.question,
  options: r.options,
  status: r.status,
  answer: r.answer,
  decidedBy: r.decided_by,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  decidedAt: r.decided_at,
});

export class PgApprovalStore implements ApprovalStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(a: NewApproval, maxPending: number): Promise<ApprovalRecord | 'limit' | 'session-ended'> {
    return this.db.withTenant(a.tenantId, async (tx) => {
      // Serialise inserts per session (transaction-scoped advisory lock), so the count below cannot race.
      await tx.query("select pg_advisory_xact_lock(hashtextextended('approvals:' || $1, 0))", [a.sessionId]);
      const live = await tx.query("select 1 from sessions where id = $1 and status in ('starting', 'active')", [a.sessionId]);
      if (live.rowCount === 0) return 'session-ended' as const;
      const { rows: counted } = await tx.query<{ n: number }>("select count(*)::int as n from approvals where session_id = $1 and status = 'pending'", [a.sessionId]);
      if (counted[0]!.n >= maxPending) return 'limit' as const;
      const { rows } = await tx.query<ApprovalRow>(
        `insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title, question, options, expires_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning ${APPROVAL_COLS}`,
        [a.id, a.tenantId, a.sessionId, a.spaceId, a.memberId, a.kind, a.title, a.question, JSON.stringify(a.options), a.expiresAt],
      );
      return toApproval(rows[0]!);
    });
  }
  async get(tenantId: string, id: string): Promise<ApprovalRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<ApprovalRow>(`select ${APPROVAL_COLS} from approvals where id = $1`, [id]));
    return rows[0] && toApproval(rows[0]);
  }
  async listByMember(tenantId: string, memberId: string, status: ApprovalStatus, limit: number): Promise<ApprovalRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ApprovalRow>(`select ${APPROVAL_COLS} from approvals where member_id = $1 and status = $2 order by created_at desc limit $3`, [memberId, status, limit]),
    );
    return rows.map(toApproval);
  }
  async resolve(tenantId: string, id: string, status: ApprovalStatus, decidedBy: string | null, answer: string | null, beforeDeadline = false): Promise<ApprovalRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ApprovalRow>(
        `update approvals set status = $2, decided_by = $3, answer = $4, decided_at = now() where id = $1 and status = 'pending' and (not $5 or expires_at > now()) returning ${APPROVAL_COLS}`,
        [id, status, decidedBy, answer, beforeDeadline],
      ),
    );
    return rows[0] && toApproval(rows[0]);
  }
  async cancelForSession(tenantId: string, sessionId: string): Promise<ApprovalRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ApprovalRow>(`update approvals set status = 'cancelled', decided_at = now() where session_id = $1 and status = 'pending' returning ${APPROVAL_COLS}`, [sessionId]),
    );
    return rows.map(toApproval);
  }
}

export class PgApprovalSweepSource implements ApprovalSweepSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async toExpire(limit: number): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string }>('select tenant_id, id from ops_approvals_to_expire($1)', [limit]));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id }));
  }
}
