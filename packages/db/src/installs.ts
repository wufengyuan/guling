// Install records (spec 041 AC14, migration 0025 `plugin_installs`): range-level installs and narrowing records under RLS.
// The definer trigger `plugin_installs_guard` re-checks every install against the version rows and both revocation lists.
import type { InstallRepository, InstallRow } from '@guling/core';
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
