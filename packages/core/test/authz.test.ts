import { describe, expect, it } from 'vitest';
import { ACTIONS, PRIVILEGED_SPACE_ROLES, can, holdsTenantAdminRole, type Action, type Principal, type Resource } from '../src/index.ts';

const p = (over: Partial<Principal>): Principal => ({ tenantId: 't', memberId: 'm', platformAdmin: false, tenantRoles: [], spaceRoles: new Map(), ...over });
const platform = p({ platformAdmin: true });
const tenantAdmin = p({ tenantRoles: ['tenant_admin'] });
const auditor = p({ tenantRoles: ['auditor'] });
const owner = p({ spaceRoles: new Map([['s1', ['space_owner', 'doctor']]]) });
const doctor = p({ spaceRoles: new Map([['s1', ['member', 'doctor']]]) });

describe('REQ-TEN-002 角色权限矩阵', () => {
  const table: [Action, Record<string, unknown>, Record<string, boolean>][] = [
    ['tenant.create', {}, { platform: true, tenantAdmin: false, auditor: false, owner: false, doctor: false }],
    ['member.create', {}, { platform: false, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['member.list', {}, { platform: false, tenantAdmin: true, auditor: true, owner: false, doctor: false }],
    ['space.create', {}, { platform: false, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['space.status', { spaceId: 's1' }, { platform: false, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['space.members.manage', { spaceId: 's1' }, { platform: false, tenantAdmin: true, auditor: false, owner: true, doctor: false }],
    ['space.members.manage', { spaceId: 's2' }, { platform: false, tenantAdmin: true, auditor: false, owner: false, doctor: false }],
    ['space.members.read', { spaceId: 's1' }, { platform: false, tenantAdmin: true, auditor: true, owner: true, doctor: false }],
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
    ['space-grant.revoke-any', { spaceId: 's1' }, { platform: false, tenantAdmin: true, auditor: false, owner: true, doctor: false, forged: false }],
    ['space-grant.read-reason', { spaceId: 's1', ownerMemberId: 'other' }, { platform: false, tenantAdmin: false, auditor: false, owner: true, doctor: false, forged: false }],
    ['space-grant.read-reason', { spaceId: 's2', ownerMemberId: 'm' }, { platform: true, tenantAdmin: true, auditor: true, owner: true, doctor: true, forged: true }],
    ['break-glass.list', { spaceId: 's1' }, { platform: false, tenantAdmin: false, auditor: true, owner: true, doctor: false, forged: false }],
    ['break-glass.list', { spaceId: 's2' }, { platform: false, tenantAdmin: false, auditor: true, owner: false, doctor: false, forged: false }],
    ['break-glass.review', {}, { platform: false, tenantAdmin: false, auditor: true, owner: false, doctor: false, forged: false }],
    ['break-glass.read-reason', { ownerMemberId: 'other' }, { platform: false, tenantAdmin: false, auditor: true, owner: false, doctor: false, forged: false }],
    ['break-glass.read-reason', { ownerMemberId: 'm' }, { platform: true, tenantAdmin: true, auditor: true, owner: true, doctor: true, forged: true }],
    ['space.members.manage', { spaceId: 's1' }, { platform: false, tenantAdmin: true, auditor: false, owner: true, doctor: false, forged: false }],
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

// Spec 048 (D4–D6, AC1, AC2, AC7): a platform role never implies a tenant role.
/** The tenant governance actions tightened by spec 048 (spec "影响面" table). */
const TIGHTENED: readonly Action[] = [
  'member.list', 'member.create', 'member.status', 'member.sso', 'member.tenant-roles',
  'space.list-all', 'space.create', 'space.status', 'space.update', 'space.members.read', 'space.members.manage',
  'tenant.retention.read', 'tenant.retention.write', 'model.list', 'model.manage', 'space.config.read',
  'instance.list', 'instance.restart', 'space.kernel', 'instructions.tenant.write', 'instructions.space.write', 'space-grant.revoke-any',
];
/** Written here, never in the source (design 1: the source does not certify itself). */
const PLATFORM_ONLY: readonly Action[] = [
  'tenant.list', 'tenant.create', 'audit.read',
  // Spec 021 AC13: the deployment's crypto suite (no tenant data) — a second written exception; the provider fields are platform-only.
  'crypto.read', 'platform.crypto.provider',
  'platform.market.import', 'platform.market.review', 'platform.market.package-decision', 'platform.market.revocation',
  'platform.market.fallback-review', 'platform.data.allowlist', 'platform.data.runners', 'platform.admin-member.status',
];
const PROBES: readonly Resource[] = [{}, { spaceId: 's1' }, { spaceId: 's2' }, { grantTenantRoles: [] }, { grantTenantRoles: ['tenant_admin'] }, { ownerMemberId: 'm' }, { ownerMemberId: 'other' }];
const grant = { grantId: 'g', expiresAt: new Date('2030-01-01T00:00:00Z') };
const FORMS: Record<string, Principal> = {
  none: p({}),
  tenantAdmin: p({ tenantRoles: ['tenant_admin'] }),
  auditor: p({ tenantRoles: ['auditor'] }),
  owner: p({ spaceRoles: new Map([['s1', ['space_owner', 'doctor']]]), memberships: new Set(['s1']) }),
  spaceMember: p({ spaceRoles: new Map([['s1', ['member', 'doctor']]]), memberships: new Set(['s1']) }),
  tenantAdminOwner: p({ tenantRoles: ['tenant_admin'], spaceRoles: new Map([['s1', ['space_owner']]]), memberships: new Set(['s1']) }),
  grantOnly: p({ spaceRoles: new Map([['s1', ['member']]]), memberships: new Set(), spaceGrants: new Map([['s1', grant]]) }),
  membershipsUnknown: p({ spaceRoles: new Map([['s1', ['space_owner']]]), memberships: undefined }),
};
const withFlag = (x: Principal): Principal => ({ ...x, platformAdmin: true });

describe('REQ-TEN-002 平台角色不隐含租户角色（规格 048）', () => {
  it('REQ-TEN-002 ACTIONS 覆盖全部 Action', () => {
    // Compile-time: every Action is in ACTIONS (Action is derived from it) and `can` is exhaustive (never check).
    expect(new Set(ACTIONS).size).toBe(ACTIONS.length);
    for (const a of [...TIGHTENED, ...PLATFORM_ONLY, 'audit.export', 'plugin.operate', 'space-grant.decide'] as const) expect(ACTIONS).toContain(a);
    for (const a of ACTIONS) for (const r of PROBES) expect(typeof can(FORMS.none!, a, r)).toBe('boolean');
  });

  it('REQ-TEN-002 平台角色不隐含租户角色：收紧的动作对只有平台身份的主体与无角色主体结果相同', () => {
    const platformOnly = withFlag(FORMS.none!);
    for (const a of TIGHTENED) for (const r of PROBES) {
      expect(can(platformOnly, a, r), `${a} ${JSON.stringify(r)}`).toBe(can(FORMS.none!, a, r));
      expect(can(platformOnly, a, r), `${a} ${JSON.stringify(r)}`).toBe(false);
    }
  });

  it('REQ-TEN-002 平台标志不改变带租户或空间角色主体的收紧动作结果', () => {
    for (const [name, x] of Object.entries(FORMS)) for (const a of TIGHTENED) for (const r of PROBES) {
      expect(can(withFlag(x), a, r), `${name} ${a} ${JSON.stringify(r)}`).toBe(can(x, a, r));
    }
  });

  it('REQ-TEN-002 只有平台身份时允许的动作集合恰为 PLATFORM_ONLY', () => {
    const platformOnly = withFlag(FORMS.none!);
    const allowed = ACTIONS.filter((a) => PROBES.some((r) => can(platformOnly, a, r) && !can(FORMS.none!, a, r)));
    expect(allowed.toSorted()).toEqual(PLATFORM_ONLY.toSorted());
    for (const a of PLATFORM_ONLY) {
      expect(can(platformOnly, a), a).toBe(true);
      expect(can(FORMS.none!, a), a).toBe(false);
    }
    for (const a of ACTIONS.filter((x) => !PLATFORM_ONLY.includes(x))) for (const r of PROBES) expect(can(platformOnly, a, r), `${a} ${JSON.stringify(r)}`).toBe(can(FORMS.none!, a, r));
  });

  it('REQ-TEN-002 平台标志不改变任何非平台动作的结果（audit.export 除外）', () => {
    for (const [name, x] of Object.entries(FORMS)) {
      for (const a of ACTIONS) {
        if (PLATFORM_ONLY.includes(a)) continue;
        for (const r of PROBES) {
          if (a === 'audit.export') {
            // Spec 018 AC8: the flag may only take the export away, never grant it.
            if (can(withFlag(x), a, r)) expect(can(x, a, r), `${name} ${r}`).toBe(true);
            continue;
          }
          expect(can(withFlag(x), a, r), `${name} ${a} ${JSON.stringify(r)}`).toBe(can(x, a, r));
        }
      }
    }
    expect(can(withFlag(FORMS.auditor!), 'audit.export')).toBe(false);
    expect(can(FORMS.auditor!, 'audit.export')).toBe(true);
  });

  it('REQ-TEN-002 平台市场与数据网络动作只授予平台身份、公开错误码不变', () => {
    const platformActions = ACTIONS.filter((a) => a.startsWith('platform.'));
    // Spec 048: eight; spec 021 AC13 adds platform.crypto.provider (the provider fields of GET /api/admin/crypto).
    expect(platformActions.length).toBe(9);
    for (const a of platformActions) {
      expect(can(withFlag(FORMS.none!), a), a).toBe(true);
      for (const [name, x] of Object.entries(FORMS)) expect(can(x, a), `${name} ${a}`).toBe(false);
      expect(can(withFlag(FORMS.tenantAdmin!), a), a).toBe(true);
    }
  });

  it('REQ-TEN-002 market.tenant.manage 与租户管理员角色等价、不授予平台身份（规格 048 安全审查 L4）', () => {
    expect(ACTIONS).toContain('market.tenant.manage');
    for (const [name, x] of Object.entries(FORMS)) {
      for (const r of PROBES) {
        expect(can(x, 'market.tenant.manage', r), `${name} ${JSON.stringify(r)}`).toBe(holdsTenantAdminRole(x));
        expect(can(withFlag(x), 'market.tenant.manage', r), `${name}+flag`).toBe(holdsTenantAdminRole(x));
      }
    }
  });

  it('REQ-TEN-002 holdsTenantAdminRole 只看租户管理员角色', () => {
    expect(holdsTenantAdminRole({ tenantRoles: ['tenant_admin'] })).toBe(true);
    expect(holdsTenantAdminRole({ tenantRoles: ['auditor'] })).toBe(false);
    expect(holdsTenantAdminRole(withFlag(FORMS.none!))).toBe(false);
  });
});
