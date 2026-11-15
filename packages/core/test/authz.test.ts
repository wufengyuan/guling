import { describe, expect, it } from 'vitest';
import { PRIVILEGED_SPACE_ROLES, can, type Action, type Principal } from '../src/index.ts';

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

describe('REQ-TEN-006 / REQ-TEN-007 临时授权与紧急访问的权限（规格 017）', () => {
  const member = (roles: Map<string, string[]>, extra: Partial<Principal> = {}) => p({ spaceRoles: roles, memberships: new Set(roles.keys()), ...extra });
  const ownerM = member(new Map([['s1', ['space_owner', 'doctor']]]));
  const doctorM = member(new Map([['s1', ['member', 'doctor']]]));
  // A grant can never carry space_owner (database constraint); even a forged principal is not an owner without membership.
  const forged = p({ spaceRoles: new Map([['s1', ['space_owner']]]), memberships: new Set(), spaceGrants: new Map([['s1', { grantId: 'g', expiresAt: new Date() }]]) });
  const who = { platform, tenantAdmin, auditor, owner: ownerM, doctor: doctorM, forged };
  const table: [Action, Record<string, unknown>, Record<string, boolean>][] = [
    ['space-grant.decide', { spaceId: 's1' }, { platform: false, tenantAdmin: false, auditor: false, owner: true, doctor: false, forged: false }],
    ['space-grant.decide', { spaceId: 's2' }, { platform: false, tenantAdmin: false, auditor: false, owner: false, doctor: false, forged: false }],
    ['space-grant.revoke-any', { spaceId: 's1' }, { platform: true, tenantAdmin: true, auditor: false, owner: true, doctor: false, forged: false }],
    ['space-grant.read-reason', { spaceId: 's1', ownerMemberId: 'other' }, { platform: false, tenantAdmin: false, auditor: false, owner: true, doctor: false, forged: false }],
    ['space-grant.read-reason', { spaceId: 's2', ownerMemberId: 'm' }, { platform: true, tenantAdmin: true, auditor: true, owner: true, doctor: true, forged: true }],
    ['break-glass.list', { spaceId: 's1' }, { platform: false, tenantAdmin: false, auditor: true, owner: true, doctor: false, forged: false }],
    ['break-glass.list', { spaceId: 's2' }, { platform: false, tenantAdmin: false, auditor: true, owner: false, doctor: false, forged: false }],
    ['break-glass.review', {}, { platform: false, tenantAdmin: false, auditor: true, owner: false, doctor: false, forged: false }],
    ['break-glass.read-reason', { ownerMemberId: 'other' }, { platform: false, tenantAdmin: false, auditor: true, owner: false, doctor: false, forged: false }],
    ['break-glass.read-reason', { ownerMemberId: 'm' }, { platform: true, tenantAdmin: true, auditor: true, owner: true, doctor: true, forged: true }],
    ['space.members.manage', { spaceId: 's1' }, { platform: true, tenantAdmin: true, auditor: false, owner: true, doctor: false, forged: false }],
  ];
  for (const [action, resource, expected] of table) {
    for (const [name, principal] of Object.entries(who)) {
      it(`REQ-TEN-006 ${name} ${expected[name] ? 'may' : 'may not'} ${action} ${JSON.stringify(resource)}`, () => {
        expect(can(principal, action, resource)).toBe(expected[name]);
      });
    }
  }

  it('REQ-TEN-006 the privileged space roles a grant can never carry', () => {
    expect(PRIVILEGED_SPACE_ROLES).toEqual(['space_owner', 'developer']);
  });
});
