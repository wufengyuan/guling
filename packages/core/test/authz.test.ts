import { describe, expect, it } from 'vitest';
import { can, type Action, type Principal } from '../src/index.ts';

const p = (over: Partial<Principal>): Principal => ({ tenantId: 't', memberId: 'm', platformAdmin: false, tenantRoles: [], spaceRoles: new Map(), ...over });
const platform = p({ platformAdmin: true });
const tenantAdmin = p({ tenantRoles: ['tenant_admin'] });
const auditor = p({ tenantRoles: ['auditor'] });
const owner = p({ spaceRoles: new Map([['s1', ['space_owner', 'doctor']]]) });
const doctor = p({ spaceRoles: new Map([['s1', ['member', 'doctor']]]) });

describe('REQ-TEN-002 角色权限矩阵', () => {
  const table: [Action, Record<string, unknown>, Record<string, boolean>][] = [
    ['tenant.create', {}, { platform: true, tenantAdmin: false, auditor: false, owner: false, doctor: false }],
    ['member.create', {}, { platform: true, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['member.list', {}, { platform: true, tenantAdmin: true, auditor: true, owner: false, doctor: false }],
    ['space.create', {}, { platform: true, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['space.status', { spaceId: 's1' }, { platform: true, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['space.members.manage', { spaceId: 's1' }, { platform: true, tenantAdmin: true, auditor: false, owner: true, doctor: false }],
    ['space.members.manage', { spaceId: 's2' }, { platform: true, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['space.members.read', { spaceId: 's1' }, { platform: true, tenantAdmin: true, auditor: true, owner: true, doctor: false }],
    ['audit.read', {}, { platform: true, tenantAdmin: false, auditor: true, owner: false, doctor: false }],
  ];
  const who = { platform, tenantAdmin, auditor, owner, doctor };
  for (const [action, resource, expected] of table) {
    for (const [name, principal] of Object.entries(who)) {
      it(`${name} ${expected[name] ? 'may' : 'may not'} ${action} ${JSON.stringify(resource)}`, () => {
        expect(can(principal, action, resource)).toBe(expected[name]);
      });
    }
  }

  it('tenant admins can grant tenant roles but never platform_admin or unknown roles', () => {
    expect(can(tenantAdmin, 'member.tenant-roles', { grantTenantRoles: ['tenant_admin', 'auditor'] })).toBe(true);
    expect(can(tenantAdmin, 'member.tenant-roles', { grantTenantRoles: ['platform_admin'] })).toBe(false);
    expect(can(platform, 'member.tenant-roles', { grantTenantRoles: ['platform_admin'] })).toBe(false);
    expect(can(owner, 'member.tenant-roles', { grantTenantRoles: [] })).toBe(false);
  });
});
