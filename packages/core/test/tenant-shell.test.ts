// Spec 057 P0 part 2: the tenant's workbench navigation style — tenant admins only, audited, invalid values refused.
import { describe, expect, it } from 'vitest';
import { TenantShellService, type AuditEvent, type Principal, type TenantShellStore, type WorkbenchNav } from '../src/index.ts';

const principal = (over: Partial<Principal> = {}): Principal => ({ tenantId: 't1', memberId: 'm1', platformAdmin: false, tenantRoles: [], spaceRoles: new Map(), memberships: new Set(), ...over });

function setup(opts: { failAudit?: boolean } = {}) {
  let nav: WorkbenchNav = 'standard';
  const store: TenantShellStore = {
    get: async () => ({ name: '示例医院', workbenchNav: nav }),
    setNav: async (_t, next) => {
      const before = nav;
      nav = next;
      return before;
    },
  };
  const audits: AuditEvent[] = [];
  const service = new TenantShellService({
    store,
    audit: {
      record: async (e: AuditEvent) => {
        if (opts.failAudit) throw new Error('audit down');
        audits.push(e);
      },
    } as never,
  });
  return { service, audits, nav: () => nav };
}

describe('规格 057 工作台导航样式', () => {
  it('REQ-CH-008 任何成员可读；租户管理员可改并写审计', async () => {
    const { service, audits } = setup();
    expect(await service.get(principal())).toEqual({ name: '示例医院', workbenchNav: 'standard' });
    expect(await service.setNav(principal({ tenantRoles: ['tenant_admin'] }), 'hospital')).toEqual({ name: '示例医院', workbenchNav: 'hospital' });
    expect(audits).toMatchObject([{ type: 'tenant.workbench-nav-changed', tenantId: 't1', actor: 'm1', before: { workbenchNav: 'standard' }, after: { workbenchNav: 'hospital' } }]);
  });

  it('REQ-CH-008 非租户管理员（含平台管理员、空间负责人）不能改', async () => {
    const { service, nav } = setup();
    for (const p of [principal(), principal({ platformAdmin: true }), principal({ tenantRoles: ['auditor'] }), principal({ spaceRoles: new Map([['s1', ['space_owner']]]), memberships: new Set(['s1']) })]) {
      await expect(service.setNav(p, 'hospital')).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect(nav()).toBe('standard');
  });

  it('REQ-CH-008 不支持的值被拒绝；审计写入失败则整次操作失败', async () => {
    const admin = principal({ tenantRoles: ['tenant_admin'] });
    await expect(setup().service.setNav(admin, 'other' as WorkbenchNav)).rejects.toMatchObject({ code: 'invalid' });
    await expect(setup({ failAudit: true }).service.setNav(admin, 'hospital')).rejects.toThrow('audit down');
  });
});
