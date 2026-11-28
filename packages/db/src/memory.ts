// Spec 056 package C (migration 0058): memory items. Every query runs under the tenant's RLS context; core decides who
// may see, propose, confirm, edit or delete, and checks the content (L1 only) before it reaches here.
// The row and port shapes match core's MemoryStore / MemoryRecord (packages/core/src/memory/memory.ts) structurally.
import type { Database } from './pool.ts';

type Scope = 'tenant' | 'space' | 'member';
type Status = 'candidate' | 'confirmed';
type Source = 'manual' | 'suggested';

export interface PgMemoryRecord {
  id: string;
  scope: Scope;
  spaceId: string | null;
  ownerMemberId: string | null;
  content: string;
  status: Status;
  source: Source;
  proposedBy: string;
  proposedByName: string | null;
  confirmedBy: string | null;
  createdAt: Date;
  confirmedAt: Date | null;
  updatedAt: Date;
  revision: number;
}

interface Row {
  id: string;
  scope: Scope;
  space_id: string | null;
  owner_member_id: string | null;
  content: string;
  status: Status;
  source: Source;
  proposed_by: string;
  proposed_by_name: string | null;
  confirmed_by: string | null;
  created_at: Date;
  confirmed_at: Date | null;
  updated_at: Date;
  revision: number;
}

const COLUMNS = `m.id, m.scope, m.space_id, m.owner_member_id, m.content, m.status, m.source, m.proposed_by, p.display_name as proposed_by_name,
  m.confirmed_by, m.created_at, m.confirmed_at, m.updated_at, m.revision`;
const FROM = 'from memory_items m left join members p on p.tenant_id = m.tenant_id and p.id = m.proposed_by';

const toRecord = (r: Row): PgMemoryRecord => ({
  id: r.id,
  scope: r.scope,
  spaceId: r.space_id,
  ownerMemberId: r.owner_member_id,
  content: r.content,
  status: r.status,
  source: r.source,
  proposedBy: r.proposed_by,
  proposedByName: r.proposed_by_name,
  confirmedBy: r.confirmed_by,
  createdAt: r.created_at,
  confirmedAt: r.confirmed_at,
  updatedAt: r.updated_at,
  revision: r.revision,
});

/** The scope filter of (scope, scopeId): the tenant has no extra column; spaces and members match theirs. */
function scopeWhere(scope: Scope, scopeId: string, first: number): { sql: string; params: unknown[] } {
  if (scope === 'tenant') return { sql: `m.scope = 'tenant'`, params: [] };
  if (scope === 'space') return { sql: `m.scope = 'space' and m.space_id = $${first}`, params: [scopeId] };
  return { sql: `m.scope = 'member' and m.owner_member_id = $${first}`, params: [scopeId] };
}

export class PgMemoryStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async list(tenantId: string, scope: Scope, scopeId: string): Promise<PgMemoryRecord[]> {
    const w = scopeWhere(scope, scopeId, 2);
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLUMNS} ${FROM} where m.tenant_id = $1 and ${w.sql} order by m.status desc, m.created_at, m.id`, [tenantId, ...w.params]));
    return rows.map(toRecord);
  }

  async get(tenantId: string, id: string): Promise<PgMemoryRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLUMNS} ${FROM} where m.tenant_id = $1 and m.id = $2`, [tenantId, id]));
    return rows[0] === undefined ? undefined : toRecord(rows[0]);
  }

  async confirmedContents(tenantId: string, scope: Scope, scopeId: string): Promise<string[]> {
    const w = scopeWhere(scope, scopeId, 2);
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ content: string }>(`select m.content from memory_items m where m.tenant_id = $1 and ${w.sql} and m.status = 'confirmed' order by m.confirmed_at, m.id`, [tenantId, ...w.params]),
    );
    return rows.map((r) => r.content);
  }

  async insert(tenantId: string, r: { id: string; scope: Scope; spaceId: string | null; ownerMemberId: string | null; content: string; status: Status; source: Source; proposedBy: string; confirmedBy: string | null }): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `insert into memory_items (tenant_id, id, scope, space_id, owner_member_id, content, status, source, proposed_by, confirmed_by, confirmed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $7::text = 'confirmed' then now() end)`,
        [tenantId, r.id, r.scope, r.spaceId, r.ownerMemberId, r.content, r.status, r.source, r.proposedBy, r.confirmedBy],
      ),
    );
  }

  /** Only while the row still has the status and revision the caller saw (security review M2). */
  async updateContent(tenantId: string, id: string, content: string, expected: { status: Status; revision: number }): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query('update memory_items set content = $3, revision = revision + 1, updated_at = now() where tenant_id = $1 and id = $2 and status = $4 and revision = $5', [tenantId, id, content, expected.status, expected.revision]),
    );
    return (rowCount ?? 0) > 0;
  }

  async confirm(tenantId: string, id: string, by: string, revision: number): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(`update memory_items set status = 'confirmed', confirmed_by = $3, confirmed_at = now(), updated_at = now() where tenant_id = $1 and id = $2 and status = 'candidate' and revision = $4`, [tenantId, id, by, revision]),
    );
    return (rowCount ?? 0) > 0;
  }

  /** A transaction-scoped advisory lock per (tenant, scope, scope id): limits are checked under it (security review L2). */
  async lockScope(tenantId: string, scope: Scope, scopeId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('select pg_advisory_xact_lock(hashtextextended($1, 56))', [`memory:${tenantId}:${scope}:${scopeId}`]));
  }

  async remove(tenantId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) => tx.query('delete from memory_items where tenant_id = $1 and id = $2', [tenantId, id]));
    return (rowCount ?? 0) > 0;
  }

  async summary(tenantId: string): Promise<{ tenantCandidates: number; spaceCandidates: { spaceId: string; count: number }[]; members: { memberId: string; count: number }[] }> {
    return this.db.withTenant(tenantId, async (tx) => {
      const pending = await tx.query<{ scope: Scope; space_id: string | null; n: string }>(
        `select scope, space_id, count(*)::text as n from memory_items where tenant_id = $1 and status = 'candidate' and scope in ('tenant', 'space') group by scope, space_id`,
        [tenantId],
      );
      const members = await tx.query<{ owner_member_id: string; n: string }>(
        `select owner_member_id, count(*)::text as n from memory_items where tenant_id = $1 and scope = 'member' group by owner_member_id order by owner_member_id`,
        [tenantId],
      );
      return {
        tenantCandidates: Number(pending.rows.find((r) => r.scope === 'tenant')?.n ?? 0),
        spaceCandidates: pending.rows.filter((r) => r.scope === 'space' && r.space_id !== null).map((r) => ({ spaceId: r.space_id!, count: Number(r.n) })),
        members: members.rows.map((r) => ({ memberId: r.owner_member_id, count: Number(r.n) })),
      };
    });
  }
}
