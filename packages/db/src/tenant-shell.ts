// Spec 057 P0 part 2: the tenant's workbench navigation style (migration 0072). Parameterised SQL only; writes only through
// set_tenant_workbench_nav (no column grant on tenants).
import type { TenantShell, TenantShellStore, WorkbenchNav } from '@guling/core';
import type { Database } from './pool.ts';

export class PgTenantShellStore implements TenantShellStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async get(tenantId: string): Promise<TenantShell | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ name: string; workbench_nav: WorkbenchNav }>('select name, workbench_nav from tenants where id = $1', [tenantId]));
    const r = rows[0];
    return r === undefined ? undefined : { name: r.name, workbenchNav: r.workbench_nav };
  }
  async setNav(tenantId: string, nav: WorkbenchNav): Promise<WorkbenchNav> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ before: WorkbenchNav }>('select set_tenant_workbench_nav($1) as before', [nav]));
    return rows[0]!.before;
  }
}
