// Spec 051 revision 2026-11-29 (migration 0066): a member's saved settings of third-party DSH plugins, and the instance's
// plugin-interface activity (model turn window). Every query runs under the tenant's RLS context; core checks the values
// (no credential, no expression, no sensitive data) before they reach here.
import type { PluginSettingsRecord, PluginSettingsStore } from '@guling/core';
import type { Database } from './pool.ts';

export class PgPluginSettingsStore implements PluginSettingsStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async list(tenantId: string, memberId: string, packageNames: readonly string[]): Promise<PluginSettingsRecord[]> {
    if (packageNames.length === 0) return [];
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ package_name: string; row_id: string; package_version: string; config: Record<string, unknown> }>(
        'select package_name, row_id, package_version, config from member_plugin_settings where tenant_id = $1 and member_id = $2 and package_name = any($3::text[]) order by row_id',
        [tenantId, memberId, [...packageNames]],
      ),
    );
    return rows.map((r) => ({ packageName: r.package_name, rowId: r.row_id, packageVersion: r.package_version, config: r.config }));
  }

  async put(tenantId: string, memberId: string, r: PluginSettingsRecord): Promise<boolean> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `insert into member_plugin_settings (tenant_id, member_id, package_name, row_id, package_version, config) values ($1, $2, $3, $4, $5, $6::jsonb)
         on conflict (tenant_id, member_id, package_name, row_id) do update set package_version = excluded.package_version, config = excluded.config, updated_at = now()
         where member_plugin_settings.config is distinct from excluded.config or member_plugin_settings.package_version is distinct from excluded.package_version
         returning 1`,
        [tenantId, memberId, r.packageName, r.rowId, r.packageVersion, JSON.stringify(r.config)],
      ),
    );
    return rows.length > 0;
  }

  async touchApp(tenantId: string, instanceId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query("update kernel_instances set app_active_at = now() where tenant_id = $1 and id = $2 and instance_class in ('personal', 'authoring')", [tenantId, instanceId]),
    );
  }
}
