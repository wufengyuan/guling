// PostgreSQL ports of executors (spec 024, migration 0039). RLS applies to every tenant-scoped call; the cross-tenant
// sweeps go through security-definer functions that return ids only.
import type { CatalogDomainRow, ExecutorEnd, ExecutorLedgerStore, ExecutorRecord, ExecutorSealContext, ExecutorSealStore, ExecutorStatus, ExecutorStore, InstanceClass } from '@guling/core';
import type { Database } from './pool.ts';

interface Row {
  id: string;
  tenant_id: string;
  parent_session_id: string;
  child_session_id: string;
  number: number;
  member_id: string;
  space_id: string;
  routing: 'per-session' | 'shared';
  model: string;
  in_domain_at_start: boolean;
  parent_route_in_domain_at_start: boolean;
  tools: string[] | null;
  human_turn_id: string | null;
  status: ExecutorStatus;
  deadline_at: Date;
  l3_served_at: Date | null;
}
const COLS = 'id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start, tools, human_turn_id, status, deadline_at, l3_served_at';
const toRecord = (r: Row): ExecutorRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  parentSessionId: r.parent_session_id,
  childSessionId: r.child_session_id,
  number: r.number,
  memberId: r.member_id,
  spaceId: r.space_id,
  routing: r.routing,
  model: r.model,
  inDomainAtStart: r.in_domain_at_start,
  parentRouteInDomainAtStart: r.parent_route_in_domain_at_start,
  tools: r.tools,
  humanTurnId: r.human_turn_id,
  status: r.status,
  deadlineAt: r.deadline_at,
  l3Served: r.l3_served_at !== null,
});
const LIVE = "('starting', 'running', 'sealing')";

/** The server's executor store (guling_app: select, insert, update of the status columns). */
export class PgExecutorStore implements ExecutorStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async get(tenantId: string, id: string): Promise<ExecutorRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLS} from executor_tasks where id = $1`, [id]));
    return rows[0] && toRecord(rows[0]);
  }
  async byChild(tenantId: string, childSessionId: string): Promise<ExecutorRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLS} from executor_tasks where child_session_id = $1`, [childSessionId]));
    return rows[0] && toRecord(rows[0]);
  }
  /** AC3 (review L): the member's transaction-scoped advisory lock first, then the parent row, then the counts. */
  async lockAndCount(tenantId: string, memberId: string, parentSessionId: string, humanTurnId: string | null) {
    return this.db.withTenant(tenantId, async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtextextended('executor:' || $1 || ':' || $2, 0))", [tenantId, memberId]);
      await tx.query('select id from sessions where id = $1 for update', [parentSessionId]);
      const { rows } = await tx.query<{ running_parent: number; running_member: number; total_parent: number; in_turn: number; next_number: number }>(
        `select (select count(*) from executor_tasks where parent_session_id = $1 and status in ${LIVE})::int as running_parent,
                (select count(*) from executor_tasks where member_id = $2 and status in ${LIVE})::int as running_member,
                (select count(*) from executor_tasks where parent_session_id = $1)::int as total_parent,
                (select count(*) from executor_tasks where parent_session_id = $1 and $3::uuid is not null and human_turn_id = $3::uuid)::int as in_turn,
                (select coalesce(max(number), 0) + 1 from executor_tasks where parent_session_id = $1)::int as next_number`,
        [parentSessionId, memberId, humanTurnId],
      );
      const r = rows[0]!;
      return { runningParent: r.running_parent, runningMember: r.running_member, totalParent: r.total_parent, inTurn: r.in_turn, nextNumber: r.next_number };
    });
  }
  /** Security review L3 / L6: the column-level insert (migration 0043); an existing id (or number) answers undefined. */
  async insert(r: Omit<ExecutorRecord, 'status' | 'deadlineAt' | 'l3Served'>): Promise<{ deadlineAt: Date } | undefined> {
    const { rows } = await this.db.withTenant(r.tenantId, (tx) =>
      tx.query<{ deadline_at: Date }>(
        `insert into executor_tasks (id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start, tools, human_turn_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) on conflict do nothing returning deadline_at`,
        [r.id, r.tenantId, r.parentSessionId, r.childSessionId, r.number, r.memberId, r.spaceId, r.routing, r.model, r.inDomainAtStart, r.parentRouteInDomainAtStart, r.tools, r.humanTurnId],
      ),
    );
    return rows[0] === undefined ? undefined : { deadlineAt: rows[0].deadline_at };
  }
  /** Security review M3 (migration 0043): set once, never cleared. */
  async markParentWrapped(tenantId: string, parentSessionId: string): Promise<void> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) => tx.query('update sessions set l3_wrapped_at = coalesce(l3_wrapped_at, now()) where id = $1 and parent_session_id is null', [parentSessionId]));
    if ((rowCount ?? 0) !== 1) throw new Error('parent session not found');
  }
  async wrappedParents(tenantId: string, spaceId?: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string }>("select id from sessions where l3_wrapped_at is not null and status in ('starting', 'active') and ($1::uuid is null or space_id = $1::uuid) order by created_at limit 10000", [spaceId ?? null]),
    );
    return rows.map((r) => r.id);
  }
  async setStatus(tenantId: string, id: string, from: readonly ExecutorStatus[], to: ExecutorStatus, end?: ExecutorEnd): Promise<boolean> {
    const terminal = !['starting', 'running', 'sealing'].includes(to);
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update executor_tasks set status = $2, end_reason = coalesce($4, end_reason), seal_mode = coalesce($5, seal_mode), replaced = coalesce($6, replaced),
                truncated = coalesce($7, truncated), rows = coalesce($8, rows), ended_at = case when $9 then now() else ended_at end
          where id = $1 and status = any($3::text[])`,
        [id, to, [...from], end?.reason ?? null, end?.mode ?? null, end?.replaced ?? null, end?.truncated ?? null, end?.rows ?? null, terminal],
      ),
    );
    return (rowCount ?? 0) > 0;
  }
  async running(tenantId: string, by: { parentSessionId: string } | { model: string } | { spaceId: string }): Promise<ExecutorRecord[]> {
    const [col, value] = 'parentSessionId' in by ? ['parent_session_id', by.parentSessionId] : 'model' in by ? ['model', by.model] : ['space_id', by.spaceId];
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLS} from executor_tasks where ${col} = $1 and status in ${LIVE} order by created_at limit 100`, [value]));
    return rows.map(toRecord);
  }
  async toExpire(limit: number): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string }>('select tenant_id, id from ops_executors_to_expire($1)', [limit]));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id }));
  }
  /** 4.10a re-review 2 (migration 0044): live wrapped root sessions of every tenant, ids only. */
  async wrappedAll(limit: number): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string }>('select tenant_id, id from ops_l3_wrapped_sessions($1)', [limit]));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id }));
  }
  async unfinished(limit: number): Promise<{ tenantId: string; id: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; id: string }>('select tenant_id, id from ops_executors_unfinished($1)', [limit]));
    return rows.map((r) => ({ tenantId: r.tenant_id, id: r.id }));
  }
}

/** The data plane's writes (guling_dataplane: three columns only, AC17 group 11). */
export class PgExecutorLedgerStore implements ExecutorLedgerStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  /** Joins the caller's tenant transaction (the `tool.called` audit row commits with it, AC7). */
  async markServed(tenantId: string, executorId: string, epoch: string): Promise<string | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ ledger_epoch: string }>(
        "update executor_tasks set l3_served_at = coalesce(l3_served_at, now()), ledger_epoch = coalesce(ledger_epoch, $2) where id = $1 and status = 'running' and unverifiable_at is null returning ledger_epoch",
        [executorId, epoch],
      ),
    );
    return rows[0]?.ledger_epoch;
  }
  async markUnverifiable(tenantId: string, executorId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update executor_tasks set unverifiable_at = coalesce(unverifiable_at, now()) where id = $1', [executorId]));
  }
}

/** The data plane's read for sealing (AC9): the executor, its parent's instance class and route, the catalog rows. */
export class PgExecutorSealStore implements ExecutorSealStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async context(tenantId: string, executorId: string): Promise<ExecutorSealContext | undefined> {
    return this.db.withTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{
        status: string; child_session_id: string; parent_session_id: string; member_id: string; space_id: string; instance_id: string;
        unverifiable: boolean; l3_served: boolean; ledger_epoch: string | null; parent_class: InstanceClass | null; preset_routes: { orchestrator?: string; executor?: string } | null; config: Record<string, unknown> | null;
      }>(
        `select e.status, e.child_session_id, e.parent_session_id, e.member_id, e.space_id, c.instance_id,
                e.unverifiable_at is not null as unverifiable, e.l3_served_at is not null as l3_served, e.ledger_epoch,
                ki.instance_class as parent_class, p.preset_routes, s.config
           from executor_tasks e
           join sessions p on p.id = e.parent_session_id
           join sessions c on c.id = e.child_session_id
           left join kernel_instances ki on ki.id = p.instance_id
           left join spaces s on s.id = e.space_id
          where e.id = $1`,
        [executorId],
      );
      const r = rows[0];
      if (r === undefined) return undefined;
      const route = (r.config?.modelRoute ?? {}) as { orchestrator?: unknown; executor?: unknown };
      const orchestrator = r.preset_routes?.orchestrator ?? (typeof route.orchestrator === 'string' ? route.orchestrator : undefined);
      const executor = r.preset_routes?.executor ?? (typeof route.executor === 'string' ? route.executor : undefined);
      const names = [orchestrator, executor].filter((n): n is string => n !== undefined);
      const cat = await tx.query<{ name: string; egress: boolean; backend: string }>('select name, egress, backend from model_catalog where name = any($1::text[])', [names]);
      const catalog = new Map<string, CatalogDomainRow>(cat.rows.map((c) => [c.name, { egress: c.egress, backend: c.backend }]));
      return {
        status: r.status, childSessionId: r.child_session_id, parentSessionId: r.parent_session_id, memberId: r.member_id, spaceId: r.space_id, instanceId: r.instance_id,
        unverifiable: r.unverifiable, l3Served: r.l3_served, ledgerEpoch: r.ledger_epoch, parentInstanceClass: r.parent_class,
        route: { ...(orchestrator === undefined ? {} : { orchestrator }), ...(executor === undefined ? {} : { executor }) }, catalog,
      };
    });
  }
}
