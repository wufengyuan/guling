// Role-based authorisation (REQ-TEN-002). Pure functions; every admin use case calls `authorize`.
import { DomainError } from './errors.ts';

export const TENANT_ROLES = ['tenant_admin', 'auditor'] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];
/** Built-in space roles; any other label is a business role tag (doctor, nurse…) without admin rights. */
export const SPACE_ADMIN_ROLES = ['space_owner'] as const;

export interface Principal {
  tenantId: string;
  memberId: string;
  platformAdmin: boolean;
  tenantRoles: readonly string[];
  /** spaceId → roles in that space. */
  spaceRoles: ReadonlyMap<string, readonly string[]>;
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
  | 'model.list'
  | 'model.manage'
  | 'space.config.read'
  | 'instance.list'
  | 'instance.restart'
  | 'space.kernel'
  | 'instructions.tenant.write'
  | 'instructions.space.write';

export interface Resource {
  spaceId?: string;
  /** Tenant roles being granted (member.tenant-roles). */
  grantTenantRoles?: readonly string[];
}

/** Platform or tenant administrators: never SSO members (spec 016), keep their password under `passwordLogin: false`. */
export const isPrivileged = (m: { platformAdmin: boolean; tenantRoles: readonly string[] }): boolean => m.platformAdmin || m.tenantRoles.includes('tenant_admin');

const isTenantAdmin = (p: Principal) => p.platformAdmin || p.tenantRoles.includes('tenant_admin');
const ownsSpace = (p: Principal, spaceId: string | undefined) => spaceId !== undefined && (p.spaceRoles.get(spaceId) ?? []).includes('space_owner');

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
  }
}

export function authorize(p: Principal, action: Action, r: Resource = {}): void {
  if (!can(p, action, r)) throw new DomainError('forbidden', '没有权限执行该操作');
}
