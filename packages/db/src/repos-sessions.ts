// PostgreSQL implementations of the runtime/session ports (spec 003). RLS applies to every tenant-scoped call.
import type { ApprovalRecord, ApprovalStatus, ApprovalStore, ApprovalSweepSource, EventStore, InstanceClass, InstanceRecord, InstanceStatus, InstanceStore, InstructionScope, InstructionStore, NewApproval, PluginDraftBinding, SessionRecord, SessionStatus, SessionStore, SessionSweepSource, StoredEvent } from '@guling/core';
import { COLUMNS, resultTooLarge, rowKeys } from '@guling/core';
import type { ColumnCrypto } from './envelope.ts';
import type { Database } from './pool.ts';

export const INSTANCE_LIST_CAP = 200;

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
  trial: boolean;
  instance_class: InstanceClass;
}
const toInstance = (r: InstanceRow): InstanceRecord => ({ id: r.id, tenantId: r.tenant_id, routeKey: r.route_key, kernelVersion: r.kernel_version, dialect: r.dialect, host: r.host, status: r.status, activeSessions: r.active_sessions, restarts: r.restarts, trial: r.trial, instanceClass: r.instance_class });

export class PgInstanceStore implements InstanceStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(r: InstanceRecord): Promise<void> {
    await this.db.withTenant(r.tenantId, (tx) =>
      // Migration 0023: `trial = (instance_class = 'trial')`; personal rows are inserted by PgPersonalStore only.
      // Spec 024 AC21: executor-pool instances carry their class and executor form (migration 0039).
      tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status, active_sessions, restarts, trial, instance_class, executor_routing) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, case when $10 then 'trial' when $11 then 'executor' else 'space' end, $12)", [
        r.id,
        r.tenantId,
        r.routeKey,
        r.kernelVersion,
        r.dialect,
        r.host,
        r.status,
        r.activeSessions,
        r.restarts,
        r.trial === true,
        r.instanceClass === 'executor',
        r.instanceClass === 'executor' ? (r.executorRouting ?? 'none') : 'none',
      ]),
    );
  }
  /**
   * The signing key version and algorithm of the instance's model credential (spec 019 AC6; spec 021: ed25519 for
   * glm3_, sm2 for glm4_ — the database refuses an algorithm other than the platform suite's).
   */
  async setModelKeyVersion(tenantId: string, id: string, version: number, alg: 'ed25519' | 'sm2' = 'ed25519'): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kernel_instances set model_key_version = $2, model_key_alg = $3 where id = $1', [id, version, alg]));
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
    // Spec 045 (security review L1): capped, never truncated (cap + 1 → 503 `result-too-large`).
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<InstanceRow>(`select * from kernel_instances order by started_at desc limit ${INSTANCE_LIST_CAP + 1}`));
    if (rows.length > INSTANCE_LIST_CAP) throw resultTooLarge();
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
  title_enc?: Buffer | null;
  created_at: Date;
  expires_at: Date;
  bg_id?: string | null;
  bg_expires_at?: Date | null;
  bg_used?: boolean;
  /** Spec 042 T013 (security review M3): persisted instance class and domain-only mark, joined at read. */
  instance_class?: 'space' | 'trial' | 'personal' | 'executor' | 'authoring' | null;
  domain_only?: boolean;
  preset_kind: 'published' | 'draft' | null;
  preset_revision_id: string | null;
  preset_draft_id: string | null;
  preset_hash: Buffer | null;
  preset_tools: string[] | null;
  preset_routes: { orchestrator?: string; executor?: string } | null;
  plugin_drafts: PluginDraftBinding[] | null;
  session_kind?: 'standard' | 'authoring';
  parent_session_id?: string | null;
  preset_title?: string | null;
  preset_revision?: number | null;
  model?: string | null;
}
const SESSION_COLS = 'id, tenant_id, space_id, member_id, instance_id, kernel_session_id, purpose, preset, status, title, title_enc, created_at, expires_at, preset_kind, preset_revision_id, preset_draft_id, preset_hash, preset_tools, preset_routes, plugin_drafts, session_kind, parent_session_id, model';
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
  presetKind: r.preset_kind,
  presetRevisionId: r.preset_revision_id,
  presetDraftId: r.preset_draft_id,
  presetHash: r.preset_hash,
  presetTools: r.preset_tools,
  presetRoutes: r.preset_routes,
  pluginDrafts: r.plugin_drafts,
  kind: r.session_kind ?? 'standard',
  parentSessionId: r.parent_session_id ?? null,
  model: r.model ?? null,
  ...(r.preset_title === undefined ? {} : { presetTitle: r.preset_title ?? null, presetRevision: r.preset_revision ?? null }),
  ...(r.bg_used === undefined ? {} : { breakGlass: r.bg_id ? { id: r.bg_id, expiresAt: r.bg_expires_at! } : null, breakGlassUsed: r.bg_used === true }),
  ...(r.domain_only === undefined ? {} : { instanceClass: r.instance_class ?? null, domainOnly: r.domain_only === true }),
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
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`${SESSION_BG_SELECT.replace('ss.title_enc', 'null::bytea as title_enc').replace('ss.title,', 'null::text as title,')} where ss.id = $1`, [id]));
    return rows[0] && toSession(rows[0]);
  }
}

export class PgSessionStore implements SessionStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto;
  constructor(db: Database, crypto: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }
  private cols(alias?: string): string {
    return SESSION_COLS.split(', ').map((c) => (c === 'title' ? this.crypto.plain('title', 'text', alias) : alias ? `${alias}.${c}` : c)).join(', ');
  }
  /**
   * Spec 036 AC11: the preset title is joined at read — the revision's, or the draft's when the session's member is its
   * author (sessions are only ever read by their owner; the row stores no title).
   */
  private select(): string {
    return SESSION_BG_SELECT.replace(SESSION_COLS.split(', ').map((c) => `ss.${c}`).join(', '), this.cols('ss')).replace(
      '\n  from sessions ss\n',
      `, coalesce(pr.title, pd.title) as preset_title, pr.revision as preset_revision,
  ki.instance_class as instance_class,
  exists (select 1 from session_events de where de.tenant_id = ss.tenant_id and de.session_id = ss.id and de.type = 'session.domain-only') as domain_only
  from sessions ss
  left join preset_revisions pr on pr.tenant_id = ss.tenant_id and pr.id = ss.preset_revision_id
  left join preset_drafts pd on pd.tenant_id = ss.tenant_id and pd.id = ss.preset_draft_id and pd.author_id = ss.member_id
  left join kernel_instances ki on ki.tenant_id = ss.tenant_id and ki.id = ss.instance_id
`,
    );
  }
  /** Decrypts the title (session-scoped key, row key = session id); a decryption failure fails the whole read. */
  private async toRecord(r: SessionRow): Promise<SessionRecord> {
    const title = await this.crypto.open<string>(r.tenant_id, COLUMNS.sessionTitle, rowKeys.id(r.id), r.id, r.title_enc, r.title);
    return toSession({ ...r, title });
  }
  async insert(r: Omit<SessionRecord, 'createdAt' | 'expiresAt' | 'kernelSessionId' | 'status' | 'title'> & { expiresAt?: Date }): Promise<SessionRecord> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(r.tenantId, (tx) =>
      tx.query<SessionRow>(
        `insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, preset, preset_kind, preset_revision_id, preset_draft_id, preset_hash, preset_tools, preset_routes, expires_at, plugin_drafts, session_kind, parent_session_id, model)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, coalesce($14::timestamptz, now() + interval '7 days'), $15::jsonb, $16, $17, $18) returning ${this.cols()}`,
        [
          r.id,
          r.tenantId,
          r.spaceId,
          r.memberId,
          r.instanceId,
          r.purpose,
          r.preset,
          r.presetKind ?? null,
          r.presetRevisionId ?? null,
          r.presetDraftId ?? null,
          r.presetHash ?? null,
          r.presetTools ?? null,
          r.presetRoutes === undefined || r.presetRoutes === null ? null : JSON.stringify(r.presetRoutes),
          r.expiresAt ?? null,
          r.pluginDrafts === undefined || r.pluginDrafts === null ? null : JSON.stringify(r.pluginDrafts),
          r.kind ?? 'standard',
          r.parentSessionId ?? null,
          r.model ?? null,
        ],
      ),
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
  /** Written once (M7): only while neither the plaintext (legacy rows) nor the ciphertext is set. */
  async setTitle(tenantId: string, id: string, title: string): Promise<void> {
    const enc = await this.crypto.seal1(tenantId, COLUMNS.sessionTitle, rowKeys.id(id), id, title);
    await this.db.withTenant(tenantId, (tx) => tx.query(`update sessions set title_enc = $2 where id = $1 and title_enc is null${this.crypto.legacy ? ' and title is null' : ''}`, [id, enc]));
  }
  async get(tenantId: string, id: string): Promise<SessionRecord | undefined> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`${this.select()} where ss.id = $1`, [id]));
    return rows[0] && this.toRecord(rows[0]);
  }
  async listByMember(tenantId: string, memberId: string): Promise<SessionRecord[]> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`${this.select()} where ss.member_id = $1 and ss.parent_session_id is null order by ss.created_at desc limit 100`, [memberId]));
    return Promise.all(rows.map((r) => this.toRecord(r)));
  }
  /**
   * Instance failure / startup reconciliation: metadata only — the title is not decrypted (null), so a tenant whose key
   * is unavailable cannot block interrupting sessions of a failed instance (spec 020; titles are not needed there).
   */
  async activeOnInstance(tenantId: string, instanceId: string): Promise<SessionRecord[]> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SessionRow>(`select ${this.cols()} from sessions where instance_id = $1 and status in ('starting', 'active')`, [instanceId]));
    return rows.map((r) => toSession({ ...r, title: null }));
  }
}

const isSeqConflict = (e: unknown) => {
  const c = (e as { code?: string }).code;
  return c === '23505' || (c === 'P0001' && /seq must be/.test(String((e as Error).message)));
};

export class PgEventStore implements EventStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto;
  /** Last sequence number per session (EventLog serialises appends per session within the process). */
  private readonly last = new Map<string, number>();
  constructor(db: Database, crypto: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }
  private async top(tenantId: string, sessionId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ top: string }>('select coalesce(max(seq), 0)::text as top from session_events where session_id = $1', [sessionId]));
    return Number(rows[0]!.top);
  }
  /**
   * The application assigns seq (spec 020: the row key `<session>:<seq>` is bound into the ciphertext), encrypts, and
   * inserts explicitly; a primary-key or 0017 trigger conflict re-reads the maximum and retries with a fresh nonce, at
   * most 3 times.
   */
  async append(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<StoredEvent> {
    // A conflict after a cached seq only means another writer appended meanwhile: re-read, not counted. Conflicts after
    // a fresh read of the maximum are retried (new nonce) at most 3 times in all.
    for (let fresh = 0; ; ) {
      const cached = this.last.get(sessionId);
      const seq = (cached ?? (await this.top(tenantId, sessionId))) + 1;
      const enc = await this.crypto.seal1(tenantId, COLUMNS.eventPayload, rowKeys.event(sessionId, seq), sessionId, payload);
      try {
        const { rows } = await this.db.withTenant(tenantId, (tx) =>
          tx.query<{ created_at: Date }>('insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, $3, $4, $5) returning created_at', [tenantId, sessionId, seq, type, enc]),
        );
        this.last.set(sessionId, seq);
        if (this.last.size > 10_000) this.last.delete(this.last.keys().next().value!);
        return { seq, type, payload, at: rows[0]!.created_at.toISOString() };
      } catch (error) {
        this.last.delete(sessionId);
        if (!isSeqConflict(error)) throw error;
        if (cached !== undefined) continue;
        if (++fresh >= 3) throw error;
        // Another writer won this seq: back off a little (jittered) before re-reading.
        await new Promise((r) => setTimeout(r, Math.random() * 10 * fresh));
      }
    }
  }
  async after(tenantId: string, sessionId: string, seq: number, limit: number): Promise<StoredEvent[]> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ seq: string; type: string; payload: Record<string, unknown> | null; payload_enc: Buffer | null; created_at: Date }>(
        `select seq, type, ${this.crypto.plain('payload', 'jsonb')}, payload_enc, created_at from session_events where session_id = $1 and seq > $2 order by seq limit $3`,
        [sessionId, seq, limit],
      ),
    );
    return Promise.all(
      rows.map(async (r) => ({
        seq: Number(r.seq),
        type: r.type,
        payload: (await this.crypto.open<Record<string, unknown>>(tenantId, COLUMNS.eventPayload, rowKeys.event(sessionId, Number(r.seq)), sessionId, r.payload_enc, r.payload))!,
        at: r.created_at.toISOString(),
      })),
    );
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
  title: string | null;
  question: string | null;
  options: string[] | null;
  status: ApprovalStatus;
  answer: string | null;
  title_enc: Buffer | null;
  question_enc: Buffer | null;
  options_enc: Buffer | null;
  answer_enc: Buffer | null;
  decided_by: string | null;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  agent?: { title: string; revision: number | null; trial: boolean } | null;
  kernel_tool_call_id?: string | null;
  kernel_input_sha256?: Buffer | null;
}

/**
 * Spec 036 AC11: the originating session's agent and version, so a member sees which agent asks before approving. The
 * draft title is joined only for the session's own member (its author); approvals are listed for that member only.
 */
const APPROVAL_AGENT = `(select json_build_object('title', coalesce(pr.title, pd.title, '已删除的草稿'), 'revision', pr.revision, 'trial', s.preset_kind = 'draft')
    from sessions s
    left join preset_revisions pr on pr.tenant_id = s.tenant_id and pr.id = s.preset_revision_id
    left join preset_drafts pd on pd.tenant_id = s.tenant_id and pd.id = s.preset_draft_id and pd.author_id = s.member_id
   where s.tenant_id = approvals.tenant_id and s.id = approvals.session_id and s.preset_kind is not null) as agent`;

export class PgApprovalStore implements ApprovalStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto;
  constructor(db: Database, crypto: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }
  private get cols(): string {
    const p = (c: string, t: 'text' | 'jsonb') => this.crypto.plain(c, t);
    return `id, tenant_id, session_id, space_id, member_id, kind, ${p('title', 'text')}, ${p('question', 'text')}, ${p('options', 'jsonb')}, status, ${p('answer', 'text')},
      title_enc, question_enc, options_enc, answer_enc, decided_by, created_at, expires_at, decided_at, kernel_tool_call_id, kernel_input_sha256`;
  }
  /** Session-scoped key, row key = approval id; any failure fails the read (no placeholders, no plaintext fallback). */
  private async toRecord(r: ApprovalRow): Promise<ApprovalRecord> {
    const k = rowKeys.id(r.id);
    const [title, question, options, answer] = await Promise.all([
      this.crypto.open<string>(r.tenant_id, COLUMNS.approvalTitle, k, r.session_id, r.title_enc, r.title),
      this.crypto.open<string>(r.tenant_id, COLUMNS.approvalQuestion, k, r.session_id, r.question_enc, r.question),
      this.crypto.open<string[]>(r.tenant_id, COLUMNS.approvalOptions, k, r.session_id, r.options_enc, r.options),
      this.crypto.open<string>(r.tenant_id, COLUMNS.approvalAnswer, k, r.session_id, r.answer_enc, r.answer),
    ]);
    return {
      id: r.id,
      tenantId: r.tenant_id,
      sessionId: r.session_id,
      spaceId: r.space_id,
      memberId: r.member_id,
      kind: r.kind,
      title: title ?? '',
      question: question ?? '',
      options: options ?? [],
      status: r.status,
      answer,
      decidedBy: r.decided_by,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      decidedAt: r.decided_at,
      ...(r.kind === 'kernel-permission' ? { kernelToolCallId: r.kernel_tool_call_id ?? null, kernelInputSha256: r.kernel_input_sha256 ?? null } : {}),
    };
  }
  async insert(a: NewApproval, maxPending: number): Promise<ApprovalRecord | 'limit' | 'session-ended'> {
    const k = rowKeys.id(a.id);
    const [title, question, options] = await this.crypto.seal(a.tenantId, [
      { col: COLUMNS.approvalTitle, rowKey: k, sessionId: a.sessionId, value: a.title },
      { col: COLUMNS.approvalQuestion, rowKey: k, sessionId: a.sessionId, value: a.question },
      { col: COLUMNS.approvalOptions, rowKey: k, sessionId: a.sessionId, value: a.options },
    ]);
    const row = await this.db.withTenant(a.tenantId, async (tx) => {
      // Serialise inserts per session (transaction-scoped advisory lock), so the count below cannot race.
      await tx.query("select pg_advisory_xact_lock(hashtextextended('approvals:' || $1, 0))", [a.sessionId]);
      const live = await tx.query("select 1 from sessions where id = $1 and status in ('starting', 'active')", [a.sessionId]);
      if (live.rowCount === 0) return 'session-ended' as const;
      const { rows: counted } = await tx.query<{ n: number }>("select count(*)::int as n from approvals where session_id = $1 and status = 'pending'", [a.sessionId]);
      if (counted[0]!.n >= maxPending) return 'limit' as const;
      const { rows } = await tx.query<ApprovalRow>(
        `insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, expires_at, kernel_tool_call_id, kernel_input_sha256) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning ${this.cols}`,
        [a.id, a.tenantId, a.sessionId, a.spaceId, a.memberId, a.kind, title, question, options, a.expiresAt, a.kernelToolCallId ?? null, a.kernelInputSha256 ?? null],
      );
      return rows[0]!;
    });
    if (typeof row === 'string') return row;
    return { ...(await this.toRecord({ ...row, title_enc: null, question_enc: null, options_enc: null })), title: a.title, question: a.question, options: a.options };
  }
  async get(tenantId: string, id: string): Promise<ApprovalRecord | undefined> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<ApprovalRow>(`select ${this.cols} from approvals where id = $1`, [id]));
    return rows[0] && this.toRecord(rows[0]);
  }
  async listByMember(tenantId: string, memberId: string, status: ApprovalStatus, limit: number): Promise<ApprovalRecord[]> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ApprovalRow>(`select ${this.cols}, ${APPROVAL_AGENT} from approvals where member_id = $1 and status = $2 order by created_at desc limit $3`, [memberId, status, limit]),
    );
    return Promise.all(rows.map(async (r) => ({ ...(await this.toRecord(r)), agent: r.agent ?? null })));
  }
  /** The answer is written once (M7): only while neither its plaintext nor its ciphertext is set. */
  async resolve(tenantId: string, id: string, status: ApprovalStatus, decidedBy: string | null, answer: string | null, beforeDeadline = false): Promise<ApprovalRecord | undefined> {
    await this.crypto.ready();
    let enc: Buffer | null = null;
    if (answer !== null) {
      const { rows: s } = await this.db.withTenant(tenantId, (tx) => tx.query<{ session_id: string }>('select session_id from approvals where id = $1', [id]));
      if (s[0] === undefined) return undefined;
      enc = await this.crypto.seal1(tenantId, COLUMNS.approvalAnswer, rowKeys.id(id), s[0].session_id, answer);
    }
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ApprovalRow>(
        `update approvals set status = $2, decided_by = $3, answer_enc = $4, decided_at = now()
          where id = $1 and status = 'pending' and (not $5 or expires_at > now()) and answer_enc is null${this.crypto.legacy ? ' and answer is null' : ''} returning ${this.cols}`,
        [id, status, decidedBy, enc, beforeDeadline],
      ),
    );
    return rows[0] && this.toRecord(rows[0]);
  }
  async cancelForSession(tenantId: string, sessionId: string): Promise<ApprovalRecord[]> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ApprovalRow>(`update approvals set status = 'cancelled', decided_at = now() where session_id = $1 and status = 'pending' returning ${this.cols}`, [sessionId]),
    );
    return Promise.all(rows.map((r) => this.toRecord(r)));
  }
}

/** Security re-review N2: overdue `kernel-permission` rows across tenants (platform context, identifiers only). */
export class PgKernelPermissionOverdueSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async overdue(limit: number): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string }>('select tenant_id, id from ops_kernel_permissions_overdue($1)', [limit]));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id }));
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
