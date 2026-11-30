// Spec 057 P0 part 2 (hospital workbench shell): the tenant's workbench navigation style. `standard` is the DSH-style
// sidebar (default); `hospital` is the 「医院版导航」. Display only: it never enters a PEP, egress, scope or audit decision
// other than the audit row of its own change.
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { authorize, type Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';

export const WORKBENCH_NAVS = ['standard', 'hospital'] as const;
export type WorkbenchNav = (typeof WORKBENCH_NAVS)[number];

export interface TenantShell {
  /** The tenant's display name (the top bar shows it until campuses come from the org tree). */
  name: string;
  workbenchNav: WorkbenchNav;
}

export interface TenantShellStore {
  get(tenantId: string): Promise<TenantShell | undefined>;
  /** Sets the style of the current tenant context; returns the previous value. */
  setNav(tenantId: string, nav: WorkbenchNav): Promise<WorkbenchNav>;
}

export class TenantShellService {
  private readonly store: TenantShellStore;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  constructor(deps: { store: TenantShellStore; audit: AuditSink; tx?: Transactor }) {
    this.store = deps.store;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
  }

  /** Any signed-in member of the tenant (the workbench lays itself out with it). */
  async get(p: Principal): Promise<TenantShell | undefined> {
    return this.store.get(p.tenantId);
  }

  async setNav(p: Principal, nav: WorkbenchNav): Promise<TenantShell> {
    authorize(p, 'tenant.workbench.write');
    if (!(WORKBENCH_NAVS as readonly string[]).includes(nav)) throw new DomainError('invalid', '不支持的导航样式');
    await this.tx.inTenant(p.tenantId, async () => {
      const before = await this.store.setNav(p.tenantId, nav);
      await this.audit.record({ type: 'tenant.workbench-nav-changed', tenantId: p.tenantId, actor: p.memberId, target: p.tenantId, before: { workbenchNav: before }, after: { workbenchNav: nav } });
    });
    const now = await this.store.get(p.tenantId);
    if (now === undefined) throw new DomainError('not-found', '租户不存在');
    return now;
  }
}
