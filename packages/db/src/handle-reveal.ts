// Spec 023 (migration 0038): the data plane's persistence for handle reveal. Plain queries in the tenant context (RLS) over
// the columns the service-role matrix grants guling_dataplane, plus the reveal_data_tool definer function (AC15). Never
// reads session event payloads or the server's tables beyond the granted columns.
import { dataPlugins, type DataToolDescriptor, type HumanTurnSource, type PendingWrite, type PendingWriteSource, type RevealBudgetStore, type RevealContext, type RevealContextSource, type RevealDataToolSource } from '@guling/core';
import type { Database } from './pool.ts';
import type { PgToolWriteStore } from './tool-writes.ts';

/** handle_reveal_budget: one row per (tenant, member, handle), `counted_at` in database time. */
export class PgRevealBudgetStore implements RevealBudgetStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async record(tenantId: string, memberId: string, handles: readonly string[]): Promise<void> {
    if (handles.length === 0) return;
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `insert into handle_reveal_budget (tenant_id, member_id, handle) select $1, $2, h from unnest($3::text[]) as h
         on conflict (tenant_id, member_id, handle) do update set counted_at = now()`,
        [tenantId, memberId, [...handles]],
      ),
    );
  }
  async snapshot(tenantId: string): Promise<{ memberId: string; handle: string; countedAt: number }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ member_id: string; handle: string; counted_at: Date }>(
        "select member_id, handle, counted_at from handle_reveal_budget where tenant_id = $1 and counted_at > now() - interval '24 hours'",
        [tenantId],
      ),
    );
    return rows.map((r) => ({ memberId: r.member_id, handle: r.handle, countedAt: r.counted_at.getTime() }));
  }
  async purge(tenantId: string): Promise<number> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) => tx.query("delete from handle_reveal_budget where tenant_id = $1 and counted_at <= now() - interval '24 hours'", [tenantId]));
    return rowCount ?? 0;
  }
  /** Active tenants (start-up rebuild and maintenance). */
  async tenants(): Promise<string[]> {
    const { rows } = await this.db.platformQuery<{ id: string }>("select id from tenants where status = 'active'", []);
    return rows.map((r) => r.id);
  }
}

/** AC9 no-human-turn (H2): the type and time columns of session_events only (the data plane cannot read payloads). */
export class PgHumanTurnSource implements HumanTurnSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async lastUserMessageAt(tenantId: string, sessionId: string, before?: number): Promise<number | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ at: Date | null }>(
        "select max(created_at) as at from session_events where tenant_id = $1 and session_id = $2 and type = 'user.message' and ($3::timestamptz is null or created_at <= $3::timestamptz)",
        [tenantId, sessionId, before === undefined ? null : new Date(before)],
      ),
    );
    return rows[0]?.at?.getTime() ?? undefined;
  }
}

interface ContextRow {
  session_member_id: string;
  space_id: string;
  purpose: string;
  session_kind: string | null;
  preset_kind: string | null;
  preset_tools: string[] | null;
  turn_started_at: Date | null;
  instance_class: string | null;
  instance_trial: boolean | null;
  instance_evaluation: boolean | null;
  parent_session_id: string | null;
  credentials: number | string | null;
  config: Record<string, unknown> | null;
  active: boolean | null;
  roles: string[] | null;
  regular_member: boolean | null;
  grant_id: string | null;
  break_glass_id: string | null;
  break_glass_minutes: number | null;
  break_glass_elapsed_s: number | string | null;
}

/**
 * AC3 items 1–2, AC5 and AC16 in one query, by (member, session), not by kernel credential and whatever the session status
 * (same conditions as auth_tool_context otherwise). The root-session test checks both sessions.parent_session_id (spec 024,
 * migration 0039) and kernel_credentials.parent_session_id (any credential of the session issued as a child).
 * The evaluation flag is false until spec 035 (as in auth_tool_context, migration 0037); NULL counts as an evaluation.
 */
export class PgRevealContextSource implements RevealContextSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async load(tenantId: string, memberId: string, sessionId: string): Promise<RevealContext | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ContextRow>(
        `select s.member_id as session_member_id, s.space_id, s.purpose, s.session_kind, s.preset_kind, s.preset_tools, s.turn_started_at,
                ki.instance_class, ki.trial as instance_trial, false as instance_evaluation,
                coalesce(s.parent_session_id, (select c.parent_session_id from kernel_credentials c
                  where c.tenant_id = s.tenant_id and c.session_id = s.id and c.parent_session_id is not null limit 1)) as parent_session_id,
                (select count(*) from kernel_credentials c where c.tenant_id = s.tenant_id and c.session_id = s.id) as credentials,
                sp.config,
                (m.status = 'active' and sp.status = 'active' and t.status = 'active' and (sm.member_id is not null or g.id is not null)) as active,
                coalesce(sm.roles, '{}'::text[]) || coalesce(g.roles, '{}'::text[]) as roles,
                sm.member_id is not null as regular_member, g.id as grant_id,
                bg.id as break_glass_id, bg.minutes as break_glass_minutes, bg.elapsed as break_glass_elapsed_s
           from sessions s
           join members m on m.tenant_id = s.tenant_id and m.id = $3
           join spaces sp on sp.tenant_id = s.tenant_id and sp.id = s.space_id
           join tenants t on t.id = s.tenant_id
           left join kernel_instances ki on ki.tenant_id = s.tenant_id and ki.id = s.instance_id
           left join space_members sm on sm.tenant_id = s.tenant_id and sm.space_id = s.space_id and sm.member_id = $3
           left join lateral (
             select g.id, g.roles from space_grants g
              where g.tenant_id = s.tenant_id and g.space_id = s.space_id and g.member_id = $3
                and g.status = 'approved' and g.starts_at <= now() and g.expires_at > now()
              limit 1) g on true
           left join lateral (
             select bg.id, bg.minutes, extract(epoch from now() - bg.started_at)::double precision as elapsed from break_glass bg
              where bg.tenant_id = s.tenant_id and bg.session_id = s.id and bg.member_id = $3 and bg.space_id = s.space_id
                and bg.ended_at is null and bg.expires_at > now()
              limit 1) bg on true
          where s.tenant_id = $1 and s.id = $2`,
        [tenantId, sessionId, memberId],
      ),
    );
    const r = rows[0];
    if (r === undefined) return undefined;
    return {
      sessionMemberId: r.session_member_id,
      spaceId: r.space_id,
      active: r.active === true,
      parentSessionId: r.parent_session_id,
      // Security review L2: no credential at all is no evidence of a root session (refused).
      rootEvidence: Number(r.credentials ?? 0) > 0 && r.parent_session_id === null,
      sessionKind: r.session_kind ?? null,
      presetKind: r.preset_kind,
      instanceClass: r.instance_class,
      instanceTrial: typeof r.instance_trial === 'boolean' ? r.instance_trial : null,
      evaluation: typeof r.instance_evaluation === 'boolean' ? r.instance_evaluation : null,
      purpose: r.purpose,
      roles: r.roles ?? [],
      config: r.config ?? {},
      presetTools: r.preset_tools,
      regularMember: r.regular_member === true,
      grantId: r.grant_id,
      breakGlass: r.break_glass_id === null ? null : { id: r.break_glass_id, minutes: Number(r.break_glass_minutes ?? 0), elapsedSeconds: Number(r.break_glass_elapsed_s ?? Number.POSITIVE_INFINITY) },
      turnStartedAt: r.turn_started_at === null ? null : r.turn_started_at.getTime(),
    };
  }
}

/** AC4: the member's own pending write to-do (database time) and its arguments under the column keyring (spec 020). */
export class PgPendingWriteSource implements PendingWriteSource {
  private readonly db: Database;
  private readonly writes: Pick<PgToolWriteStore, 'get'>;
  constructor(db: Database, writes: Pick<PgToolWriteStore, 'get'>) {
    this.db = db;
    this.writes = writes;
  }
  async load(tenantId: string, memberId: string, approvalId: string): Promise<PendingWrite | 'not-found' | 'not-pending'> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string; created_at: Date; pending: boolean }>(
        "select session_id, created_at, (status = 'pending' and (expires_at is null or expires_at > now())) as pending from approvals where tenant_id = $1 and id = $2 and member_id = $3 and kind = 'write'",
        [tenantId, approvalId, memberId],
      ),
    );
    const a = rows[0];
    if (a === undefined) return 'not-found';
    if (a.pending !== true) return 'not-pending';
    const w = await this.writes.get(tenantId, approvalId);
    if (w === undefined || w.sessionId !== a.session_id) return 'not-found';
    return { sessionId: a.session_id, createdAt: a.created_at.getTime(), connector: w.connector, tool: w.tool, args: w.args };
  }
}

/** AC15: one call of reveal_data_tool (tenant from the session setting); the row must parse as a tight confirmation. */
export class PgRevealDataToolSource implements RevealDataToolSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async now(tenantId: string, sessionId: string, mountId: string, tool: string) {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{
        install_id: string; archive_sha256: Buffer; server: string; ceiling_roles: string[] | null; roles: string[] | null; refusal: string | null;
        declared: dataPlugins.DataToolDecl | null; confirmed: dataPlugins.Confirmation | null; observed: dataPlugins.ObservedTool | null; signature: Buffer | null; tool_roles: string[] | null;
      }>('select install_id, archive_sha256, server, ceiling_roles, roles, refusal, declared, confirmed, observed, signature, tool_roles from reveal_data_tool($1, $2, $3)', [sessionId, mountId, tool]),
    );
    const r = rows[0];
    if (r === undefined || r.declared === null || r.confirmed === null || r.observed === null || r.signature === null) return undefined;
    if (dataPlugins.confirmationProblem(r.declared, r.confirmed) !== undefined) return undefined;
    const descriptor: DataToolDescriptor = dataPlugins.toolDescriptorOf(r.declared, r.confirmed, { installId: r.install_id, archiveSha256: r.archive_sha256.toString('hex'), server: r.server, mountId, sandboxKey: '', runnerId: '', observed: r.observed, signature: r.signature.toString('hex'), toolRoles: r.tool_roles });
    return { descriptor, ceilingRoles: r.ceiling_roles, roles: r.roles, refusal: r.refusal };
  }
}
