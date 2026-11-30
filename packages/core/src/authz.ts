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
  /**
   * Spec 057: the member's spaces that are team spaces. A team space's owner is whoever created it, so the owner powers
   * that a tenant admin used to hand out (authoring, plugin review, reading the model catalog) do not come with it.
   * Absent = none known (principals built outside TenancyService.principal).
   */
  teamSpaces?: ReadonlySet<string>;
}

/** Every authorisation action (spec 048 AC2: a runtime list, `Action` is derived from it, `can` is exhaustive). */
export const ACTIONS = [
  'tenant.list',
  'tenant.create',
  'member.list',
  'member.create',
  'member.status',
  'member.tenant-roles',
  'member.sso',
  'space.list-all',
  'space.create',
  'space.update',
  'space.status',
  'space.members.read',
  'space.members.manage',
  // Spec 057 (hospital edition): the org tree, members' unit and title, the team-space switch (manage) and reading them
  // in the console (read); a space's kind, parent and org binding (placement). Tenant admin role only (read: also auditors).
  'org.read',
  'org.manage',
  'space.placement',
  'audit.read',
  'audit.export',
  'tenant.retention.read',
  'tenant.retention.write',
  // Spec 057: the tenant's workbench navigation style (display only).
  'tenant.workbench.write',
  'model.list',
  'model.manage',
  'space.config.read',
  'instance.list',
  'instance.restart',
  'space.kernel',
  'instructions.tenant.write',
  'instructions.space.write',
  'space-grant.decide',
  'space-grant.revoke-any',
  'space-grant.read-reason',
  'break-glass.list',
  'break-glass.review',
  'break-glass.read-reason',
  'preset.author',
  'preset.retire',
  'preset.history',
  'plugin.author',
  'plugin.review',
  'plugin.view',
  'plugin.operate',
  // Spec 041 / 045: the tenant market (entries, submissions, review queue, promotion, platform openings) — the tenant
  // admin role only (spec 048 security review L4: a named action instead of a check inside the service).
  'market.tenant.manage',
  // Spec 021 AC13: GET /api/admin/crypto (the deployment's suite, switch times and algorithms; no tenant data).
  'crypto.read',
  // Spec 048 (D5): platform-only actions, granted by the platform flag alone (never by a tenant role).
  'platform.market.import',
  'platform.market.review',
  'platform.market.package-decision',
  'platform.market.revocation',
  'platform.market.fallback-review',
  'platform.data.allowlist',
  'platform.data.runners',
  'platform.admin-member.status',
  // Spec 021 AC13: the provider and software-KEK fields of GET /api/admin/crypto.
  'platform.crypto.provider',
] as const;
export type Action = (typeof ACTIONS)[number];

export interface Resource {
  spaceId?: string;
  /** Tenant roles being granted (member.tenant-roles). */
  grantTenantRoles?: readonly string[];
  /** The member who requested a grant / started a break-glass access (…read-reason). */
  ownerMemberId?: string;
}

/** Platform or tenant administrators: never SSO members (spec 016), keep their password under `passwordLogin: false`. */
export const isPrivileged = (m: { platformAdmin: boolean; tenantRoles: readonly string[] }): boolean => m.platformAdmin || m.tenantRoles.includes('tenant_admin');

/** Spec 048 (D4): the tenant administrator ROLE only — a platform role never implies a tenant role. */
export const holdsTenantAdminRole = (p: Pick<Principal, 'tenantRoles'>): boolean => p.tenantRoles.includes('tenant_admin');
/** Spec 048 (D5): the platform flag — read here and nowhere else in core authorisation (source scan, AC7). */
const holdsPlatformRole = (p: Principal): boolean => p.platformAdmin;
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
  spaceId !== undefined && !inTeamSpace(p, spaceId) && p.memberships !== undefined && p.memberships.has(spaceId) && (p.spaceRoles.get(spaceId) ?? []).some((r) => r === 'developer' || r === 'space_owner');
/** Spec 057 (security review M1): no authoring or plugin review in team spaces. */
const inTeamSpace = (p: Principal, spaceId: string): boolean => p.teamSpaces?.has(spaceId) === true;

export function can(p: Principal, action: Action, r: Resource = {}): boolean {
  switch (action) {
    case 'tenant.list':
    case 'tenant.create':
    case 'platform.market.import':
    case 'platform.market.review':
    case 'platform.market.package-decision':
    case 'platform.market.revocation':
    case 'platform.market.fallback-review':
    case 'platform.data.allowlist':
    case 'platform.data.runners':
    // A platform-flagged member's status (spec 048 D7); the caller also needs member.status, i.e. both roles.
    case 'platform.admin-member.status':
    case 'platform.crypto.provider':
      return holdsPlatformRole(p);
    case 'member.list':
      return holdsTenantAdminRole(p) || isAuditor(p);
    case 'member.create':
    case 'member.status':
    case 'member.sso':
    case 'space.list-all':
    case 'space.create':
    case 'space.status':
    case 'space.placement':
    case 'org.manage':
      return holdsTenantAdminRole(p);
    case 'org.read':
      return holdsTenantAdminRole(p) || isAuditor(p);
    case 'member.tenant-roles':
      // Tenant admins may grant tenant roles; platform_admin is never grantable through the API.
      return holdsTenantAdminRole(p) && (r.grantTenantRoles ?? []).every((role) => (TENANT_ROLES as readonly string[]).includes(role));
    case 'space.update':
    case 'space.members.manage':
      return holdsTenantAdminRole(p) || ownsSpace(p, r.spaceId);
    case 'space.members.read':
      return holdsTenantAdminRole(p) || ownsSpace(p, r.spaceId) || isAuditor(p);
    case 'audit.read':
      // Spec 048 (D6): the one tenant interface the platform role is granted — the written exception in PLATFORM_ONLY,
      // in the admin's own tenant only (the principal's tenantId comes from the session; ADR-0023 / spec 018).
      return isAuditor(p) || holdsPlatformRole(p);
    case 'audit.export':
      // Spec 018 AC8: the tenant's own auditor only — never a tenant admin or platform admin (also a database constraint).
      return isAuditor(p) && !holdsTenantAdminRole(p) && !holdsPlatformRole(p);
    case 'tenant.retention.read':
      return holdsTenantAdminRole(p) || isAuditor(p);
    case 'tenant.retention.write':
    case 'tenant.workbench.write':
      return holdsTenantAdminRole(p);
    case 'model.list':
      // Space owners pick models for their spaces' routes.
      return holdsTenantAdminRole(p) || [...p.spaceRoles].some(([spaceId, roles]) => roles.includes('space_owner') && !inTeamSpace(p, spaceId));
    case 'model.manage':
      return holdsTenantAdminRole(p);
    case 'space.config.read':
      return holdsTenantAdminRole(p) || ownsSpace(p, r.spaceId) || isAuditor(p);
    case 'instance.list':
    case 'instance.restart':
    case 'space.kernel':
    case 'instructions.tenant.write':
      return holdsTenantAdminRole(p);
    case 'instructions.space.write':
      return holdsTenantAdminRole(p) || ownsSpace(p, r.spaceId);
    case 'space-grant.decide':
      return ownsSpace(p, r.spaceId);
    case 'space-grant.revoke-any':
      return holdsTenantAdminRole(p) || ownsSpace(p, r.spaceId);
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
      return holdsTenantAdminRole(p) || ownsSpace(p, r.spaceId);
    case 'preset.history':
      return holdsPresetAuthor(p, r.spaceId) || holdsTenantAdminRole(p) || isAuditor(p);
    // Spec 038 design 7: the same author role as presets (developer / space_owner through regular membership).
    case 'plugin.author':
      return holdsPresetAuthor(p, r.spaceId);
    // Review: a regular space owner (the service also refuses the author; the tenant-admin fallback is decided there).
    case 'plugin.review':
      return ownsSpace(p, r.spaceId) && !inTeamSpace(p, r.spaceId!);
    // Published versions: author-role holders, the space owner, tenant admins; auditors get metadata only.
    case 'plugin.view':
      return holdsPresetAuthor(p, r.spaceId) || ownsSpace(p, r.spaceId) || holdsTenantAdminRole(p) || isAuditor(p);
    // Retire / resume: the space owner or the tenant admin role (never the platform role alone).
    case 'plugin.operate':
      return holdsTenantAdminRole(p) || ownsSpace(p, r.spaceId);
    case 'market.tenant.manage':
      return holdsTenantAdminRole(p);
    case 'crypto.read':
      // Spec 021 AC13: deployment-wide facts only (suite, switch times, algorithms) — like audit.read, a written exception
      // in PLATFORM_ONLY: the platform role reads it without a tenant role.
      return holdsTenantAdminRole(p) || isAuditor(p) || holdsPlatformRole(p);
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}

export function authorize(p: Principal, action: Action, r: Resource = {}): void {
  if (!can(p, action, r)) throw new DomainError('forbidden', '没有权限执行该操作');
}
