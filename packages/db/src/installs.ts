// Install records (spec 041 AC14, migration 0025 `plugin_installs`): range-level installs and narrowing records under RLS.
// The definer trigger `plugin_installs_guard` re-checks every install against the version rows and both revocation lists.
import type { AdminInstallQuery, AdminInstallRecord, AdminInstallsRepository, InstallRepository, InstallRow, RowDisable, RowDisableRepository } from '@guling/core';
import { marketError } from './market.ts';
import type { Database } from './pool.ts';

interface Row {
  id: string;
  kind: 'install' | 'disable';
  scope: InstallRow['scope'];
  space_id: string | null;
  member_id: string | null;
  source: InstallRow['source'];
  entry_id: string | null;
  package_name: string;
  version_id: string | null;
  archive_sha256: Buffer | null;
  created_by: string;
}
const COLS = 'id, kind, scope, space_id, member_id, source, entry_id, package_name, version_id, archive_sha256, created_by';
const toRow = (r: Row) => ({ id: r.id, kind: r.kind, scope: r.scope, spaceId: r.space_id, memberId: r.member_id, source: r.source, entryId: r.entry_id, packageName: r.package_name, versionId: r.version_id, sha256: r.archive_sha256?.toString('hex') ?? null, createdBy: r.created_by });

export class PgInstallRepository implements InstallRepository {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async rows(tenantId: string): Promise<InstallRow[]> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLS} from plugin_installs order by created_at, id`))).rows.map(toRow);
  }

  async get(tenantId: string, id: string) {
    const r = (await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLS} from plugin_installs where id = $1`, [id]))).rows[0];
    return r === undefined ? undefined : toRow(r);
  }

  async insert(tenantId: string, r: InstallRow & { createdBy: string }): Promise<void> {
    try {
      await this.db.withTenant(tenantId, (tx) => tx.query(`insert into plugin_installs (id, tenant_id, kind, scope, space_id, member_id, source, entry_id, package_name, version_id, archive_sha256, created_by)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`, [r.id, tenantId, r.kind, r.scope, r.spaceId, r.memberId, r.source, r.entryId, r.packageName, r.versionId, r.sha256 === null ? null : Buffer.from(r.sha256, 'hex'), r.createdBy]));
    } catch (error) {
      throw marketError(error);
    }
  }

  async updateVersion(tenantId: string, id: string, versionId: string, sha256: string, actor: string): Promise<void> {
    try {
      await this.db.withTenant(tenantId, (tx) => tx.query('update plugin_installs set version_id = $2, archive_sha256 = $3, updated_by = $4, updated_at = now() where id = $1', [id, versionId, Buffer.from(sha256, 'hex'), actor]));
    } catch (error) {
      throw marketError(error);
    }
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from plugin_installs where id = $1', [id]));
  }
}

/** Spec 042 AC6 (migration 0026 `plugin_row_disables`): a member's row disables, member-wide, under RLS. */
export class PgRowDisableRepository implements RowDisableRepository {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async list(tenantId: string, memberId: string): Promise<RowDisable[]> {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; package_name: string; row_id: string }>('select id, package_name, row_id from plugin_row_disables where member_id = $1 order by created_at, id', [memberId]));
    return r.rows.map((x) => ({ id: x.id, packageName: x.package_name, rowId: x.row_id }));
  }

  async get(tenantId: string, id: string): Promise<(RowDisable & { memberId: string }) | undefined> {
    const r = (await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; package_name: string; row_id: string; member_id: string }>('select id, package_name, row_id, member_id from plugin_row_disables where id = $1', [id]))).rows[0];
    return r === undefined ? undefined : { id: r.id, packageName: r.package_name, rowId: r.row_id, memberId: r.member_id };
  }

  /** Security review L3: count and insert under a transaction-level advisory lock per member. */
  async insert(tenantId: string, d: RowDisable & { memberId: string }, limit: number): Promise<{ id: string; created: boolean } | 'limit'> {
    return this.db.withTenant(tenantId, async (tx) => {
      await tx.query("select pg_advisory_xact_lock(hashtext('row-disables:' || $1::text))", [d.memberId]);
      const existing = (await tx.query<{ id: string }>('select id from plugin_row_disables where member_id = $1 and package_name = $2 and row_id = $3', [d.memberId, d.packageName, d.rowId])).rows[0];
      if (existing !== undefined) return { id: existing.id, created: false };
      const n = (await tx.query<{ n: number }>('select count(*)::int as n from plugin_row_disables where member_id = $1', [d.memberId])).rows[0]!.n;
      if (n >= limit) return 'limit' as const;
      await tx.query('insert into plugin_row_disables (id, tenant_id, member_id, package_name, row_id) values ($1, $2, $3, $4, $5)', [d.id, tenantId, d.memberId, d.packageName, d.rowId]);
      return { id: d.id, created: true };
    });
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from plugin_row_disables where id = $1', [id]));
  }
}

/**
 * Spec 045 design 2.1 / 2.2: the console's install list under RLS. The caller's visibility is a fixed predicate (a space
 * owner never sees member installs); the cursor only gives the lower bound of the sort key (scope, space, root name, id).
 */
export class PgAdminInstallsRepository implements AdminInstallsRepository {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async listForAdmin(tenantId: string, q: AdminInstallQuery): Promise<AdminInstallRecord[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: (n: string) => string, v: unknown) => {
      params.push(v);
      where.push(sql(`$${params.length}`));
    };
    add((n) => `i.kind = ${n}`, q.list === 'installs' ? 'install' : 'disable');
    if (q.list === 'disables') where.push("i.scope = 'space'");
    if (!q.visibility.all) add((n) => `i.scope in ('space', 'tenant') and (i.scope = 'tenant' or i.space_id = any(${n}::uuid[]))`, q.visibility.spaces);
    if (q.scope !== undefined) add((n) => `i.scope = ${n}`, q.scope);
    if (q.spaceId !== undefined) add((n) => `i.scope = 'space' and i.space_id = ${n}::uuid`, q.spaceId);
    if (q.packageName !== undefined) add((n) => `i.package_name = ${n}`, q.packageName);
    if (q.after !== undefined) {
      params.push(...q.after);
      const b = params.length - 3;
      where.push(`(i.scope, coalesce(i.space_id::text, ''), i.package_name, i.id::text) > ($${b}, $${b + 1}, $${b + 2}, $${b + 3})`);
    }
    params.push(q.limit);
    const sql = `select i.id, i.kind, i.scope, i.space_id, s.name as space_name, i.member_id, mm.display_name as member_name, i.source, i.entry_id, i.package_name, i.version_id,
        i.archive_sha256, i.created_by, cb.display_name as created_by_name, i.created_at, i.updated_by, ub.display_name as updated_by_name, i.updated_at,
        e.title as tenant_title, e.kind as tenant_kind, v.version as tenant_version
      from plugin_installs i
      left join spaces s on s.tenant_id = i.tenant_id and s.id = i.space_id
      left join members mm on mm.tenant_id = i.tenant_id and mm.id = i.member_id
      left join members cb on cb.tenant_id = i.tenant_id and cb.id = i.created_by
      left join members ub on ub.tenant_id = i.tenant_id and ub.id = i.updated_by
      left join market_versions v on i.source = 'tenant' and v.tenant_id = i.tenant_id and v.id = i.version_id
      left join market_entries e on i.source = 'tenant' and e.tenant_id = i.tenant_id and e.id = i.entry_id
      where ${where.join(' and ')}
      order by i.scope, coalesce(i.space_id::text, ''), i.package_name, i.id::text
      limit $${params.length}`;
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Record<string, unknown>>(sql, params));
    return r.rows.map((x) => ({
      id: x.id as string, kind: x.kind as 'install' | 'disable', scope: x.scope as AdminInstallRecord['scope'], spaceId: (x.space_id as string | null) ?? null, spaceName: (x.space_name as string | null) ?? null,
      memberId: (x.member_id as string | null) ?? null, memberName: (x.member_name as string | null) ?? null, source: (x.source as AdminInstallRecord['source']) ?? null, entryId: (x.entry_id as string | null) ?? null,
      packageName: x.package_name as string, versionId: (x.version_id as string | null) ?? null, sha256: (x.archive_sha256 as Buffer | null)?.toString('hex') ?? null,
      createdBy: x.created_by as string, createdByName: (x.created_by_name as string | null) ?? '', createdAt: x.created_at as Date, updatedBy: (x.updated_by as string | null) ?? null,
      updatedByName: (x.updated_by_name as string | null) ?? null, updatedAt: (x.updated_at as Date | null) ?? null, tenantTitle: (x.tenant_title as string | null) ?? null,
      tenantKind: (x.tenant_kind as 'dsh' | 'data' | null) ?? null, tenantVersion: (x.tenant_version as string | null) ?? null,
    }));
  }

  async instancesInUse(tenantId: string, installIds: readonly string[], owned: readonly string[] | null): Promise<Map<string, number>> {
    if (installIds.length === 0) return new Map();
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ install_id: string; n: number }>(
      `select ins.id as install_id, count(ki.id)::int as n
       from plugin_installs ins
       join kernel_instances ki
         on ki.tenant_id = ins.tenant_id
        and ki.instance_class in ('personal', 'authoring')
        and ki.status in ('starting', 'ready')
        and (ins.scope = 'tenant' or (ins.scope = 'space' and ki.space_id = ins.space_id) or (ins.scope = 'member' and ki.member_id = ins.member_id))
        and ($2::uuid[] is null or ki.space_id = any($2::uuid[]))
       join lateral (
         select p.plugins from profile_preparations p
         where p.tenant_id = ki.tenant_id and p.instance_id = ki.id and p.generation = ki.profile_generation and p.outcome = 'ok'
         order by p.attempt desc limit 1) cur on true
       where ins.id = any($1::uuid[])
         and exists (select 1 from jsonb_array_elements(cur.plugins) e where e->>'sha256' = encode(ins.archive_sha256, 'hex'))
       group by ins.id`, [installIds, owned]));
    return new Map(r.rows.map((x) => [x.install_id, x.n]));
  }
}
