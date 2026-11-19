// Install records (spec 041 AC14, migration 0025 `plugin_installs`): range-level installs and narrowing records under RLS.
// The definer trigger `plugin_installs_guard` re-checks every install against the version rows and both revocation lists.
import type { InstallRepository, InstallRow, RowDisable, RowDisableRepository } from '@guling/core';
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
