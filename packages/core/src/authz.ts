// Role-based authorisation (REQ-TEN-002). Pure functions; every admin use case calls `authorize`.
import { DomainError } from './errors.ts';

export const TENANT_ROLES = ['tenant_admin', 'auditor'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];
/** Built-in space roles; any other label is a business role tag (doctor, nurse…) without admin rights. */
export const SPACE_ADMIN_ROLES = ['space_owner'] as const;
/** Space roles a temporary grant can never carry (spec 017 AC8; also a database constraint). */
export const PRIVILEGED_SPACE_ROLES: readonly string[] = ['space_owner', 'developer'];

export interface SpaceGrantRef {
  grantId: string;
  expiresAt: Date;
}

export interface Principal {
  tenantId: string;
  memberId: string;
  platformAdmin: boolean;
  tenantRoles: readonly string[];
  /** spaceId → effective roles in that space: member roles ∪ roles of a valid temporary grant (spec 017). */
  spaceRoles: ReadonlyMap<string, readonly string[]>;
  /** Spaces with a `space_members` row (regular membership). Absent = unknown: nothing that needs it is allowed. */
  memberships?: ReadonlySet<string>;
  /** spaceId → valid temporary grant (by database time). */
  spaceGrants?: ReadonlyMap<string, SpaceGrantRef>;
}

export type Action =
  | 'tenant.list'
  | 'tenant.create'
  | 'member.list'
  | 'member.create'
  | 'member.status'
  | 'member.tenant-roles'
  | 'member.sso'
  | 'space.list-all'
  | 'space.create'
  | 'space.update'
  | 'space.status'
  | 'space.members.read'
  | 'space.members.manage'
  | 'audit.read'
  | 'audit.export'
  | 'tenant.retention.read'
  | 'tenant.retention.write'
  | 'model.list'
  | 'model.manage'
  | 'space.config.read'
  | 'instance.list'
  | 'instance.restart'
  | 'space.kernel'
  | 'instructions.tenant.write'
  | 'instructions.space.write'
  | 'space-grant.decide'
  | 'space-grant.revoke-any'
  | 'space-grant.read-reason'
  | 'break-glass.list'
  | 'break-glass.review'
  | 'break-glass.read-reason'
  | 'preset.author'
  | 'preset.retire'
  | 'preset.history'
  | 'plugin.author'
  | 'plugin.review'
  | 'plugin.view'
  | 'plugin.operate';

export interface Resource {
  spaceId?: string;
  /** Tenant roles being granted (member.tenant-roles). */
  grantTenantRoles?: readonly string[];
  /** The member who requested a grant / started a break-glass access (…read-reason). */
  ownerMemberId?: string;
}

/** Platform or tenant administrators: never SSO members (spec 016), keep their password under `passwordLogin: false`. */
export const isPrivileged = (m: { platformAdmin: boolean; tenantRoles: readonly string[] }): boolean => m.platformAdmin || m.tenantRoles.includes('tenant_admin');

const isTenantAdmin = (p: Principal) => p.platformAdmin || p.tenantRoles.includes('tenant_admin');
/**
 * space_owner comes from regular membership only: a grant can never carry it (database constraint), and when the
 * principal says which spaces are regular memberships, a space outside them is never "owned" (defence in depth).
 */
export const ownsSpace = (p: Principal, spaceId: string | undefined): boolean =>
  spaceId !== undefined && (p.memberships === undefined || p.memberships.has(spaceId)) && (p.spaceRoles.get(spaceId) ?? []).includes('space_owner');
const isAuditor = (p: Principal) => p.tenantRoles.includes('auditor');
/**
 * Spec 036: developer or space_owner from REGULAR membership only (a grant never carries either; when memberships are
 * unknown, nothing that needs them is allowed).
 */
export const holdsPresetAuthor = (p: Principal, spaceId: string | undefined): boolean =>
  spaceId !== undefined && p.memberships !== undefined && p.memberships.has(spaceId) && (p.spaceRoles.get(spaceId) ?? []).some((r) => r === 'developer' || r === 'space_owner');

export function can(p: Principal, action: Action, r: Resource = {}): boolean {
  switch (action) {
    case 'tenant.list':
    case 'tenant.create':
      return p.platformAdmin;
    case 'member.list':
      return isTenantAdmin(p) || p.tenantRoles.includes('auditor');
    case 'member.create':
    case 'member.status':
    case 'member.sso':
    case 'space.list-all':
    case 'space.create':
    case 'space.status':
      return isTenantAdmin(p);
    case 'member.tenant-roles':
      // Tenant admins may grant tenant roles; platform_admin is never grantable through the API.
      return isTenantAdmin(p) && (r.grantTenantRoles ?? []).every((role) => (TENANT_ROLES as readonly string[]).includes(role));
    case 'space.update':
    case 'space.members.manage':
      return isTenantAdmin(p) || ownsSpace(p, r.spaceId);
    case 'space.members.read':
      return isTenantAdmin(p) || ownsSpace(p, r.spaceId) || p.tenantRoles.includes('auditor');
    case 'audit.read':
      return p.tenantRoles.includes('auditor') || p.platformAdmin;
    case 'audit.export':
      // Spec 018 AC8: the tenant's own auditor only — never a tenant admin or platform admin (also a database constraint).
      return isAuditor(p) && !p.tenantRoles.includes('tenant_admin') && !p.platformAdmin;
    case 'tenant.retention.read':
      return isTenantAdmin(p) || isAuditor(p);
    case 'tenant.retention.write':
      return isTenantAdmin(p);
    case 'model.list':
      // Space owners pick models for their spaces' routes.
      return isTenantAdmin(p) || [...p.spaceRoles.values()].some((roles) => roles.includes('space_owner'));
    case 'model.manage':
      return isTenantAdmin(p);
    case 'space.config.read':
      return isTenantAdmin(p) || ownsSpace(p, r.spaceId) || p.tenantRoles.includes('auditor');
    case 'instance.list':
    case 'instance.restart':
    case 'space.kernel':
    case 'instructions.tenant.write':
      return isTenantAdmin(p);
    case 'instructions.space.write':
      return isTenantAdmin(p) || ownsSpace(p, r.spaceId);
    case 'space-grant.decide':
      return ownsSpace(p, r.spaceId);
    case 'space-grant.revoke-any':
      return isTenantAdmin(p) || ownsSpace(p, r.spaceId);
    case 'space-grant.read-reason':
      return (r.ownerMemberId !== undefined && r.ownerMemberId === p.memberId) || ownsSpace(p, r.spaceId);
    case 'break-glass.list':
      return isAuditor(p) || ownsSpace(p, r.spaceId);
    case 'break-glass.review':
      return isAuditor(p);
    case 'break-glass.read-reason':
      return isAuditor(p) || (r.ownerMemberId !== undefined && r.ownerMemberId === p.memberId);
    case 'preset.author':
      return holdsPresetAuthor(p, r.spaceId);
    case 'preset.retire':
      // Spec 036 section 10: the tenant admin role, never the platform role.
      return p.tenantRoles.includes('tenant_admin') || ownsSpace(p, r.spaceId);
    case 'preset.history':
      return holdsPresetAuthor(p, r.spaceId) || p.tenantRoles.includes('tenant_admin') || isAuditor(p);
    // Spec 038 design 7: the same author role as presets (developer / space_owner through regular membership).
    case 'plugin.author':
      return holdsPresetAuthor(p, r.spaceId);
    // Review: a regular space owner (the service also refuses the author; the tenant-admin fallback is decided there).
    case 'plugin.review':
      return ownsSpace(p, r.spaceId);
    // Published versions: author-role holders, the space owner, tenant admins; auditors get metadata only.
    case 'plugin.view':
      return holdsPresetAuthor(p, r.spaceId) || ownsSpace(p, r.spaceId) || p.tenantRoles.includes('tenant_admin') || isAuditor(p);
    // Retire / resume: the space owner or the tenant admin role (never the platform role alone).
    case 'plugin.operate':
      return p.tenantRoles.includes('tenant_admin') || ownsSpace(p, r.spaceId);
  }
}

export function authorize(p: Principal, action: Action, r: Resource = {}): void {
  if (!can(p, action, r)) throw new DomainError('forbidden', '没有权限执行该操作');
}
