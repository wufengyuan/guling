// Tenancy model and use cases (REQ-TEN-001/002/004, spec 002 AC4–AC6).
import { hashPassword } from '@guling/crypto';
import { authorize, type Principal } from './authz.ts';
import type { CredentialService } from './credentials.ts';
import { DomainError } from './errors.ts';
import type { WebSessionService } from './web-sessions.ts';

export type Status = 'active' | 'disabled';

export interface Tenant {
  id: string;
  code: string;
  name: string;
  status: Status;
}

export interface Member {
  id: string;
  tenantId: string;
  login: string;
  displayName: string;
  tenantRoles: string[];
  platformAdmin: boolean;
  status: Status;
}

export interface Space {
  id: string;
  tenantId: string;
  name: string;
  status: Status;
  configRevision: number;
  /** Kernel version pinned for the space; undefined = support-matrix production version. */
  kernelVersion?: string;
}

export interface SpaceMember {
  spaceId: string;
  memberId: string;
  roles: string[];
}

/** Storage port. Tenant-scoped methods run under RLS for `tenantId`. */
export interface TenancyRepo {
  listTenants(): Promise<Tenant[]>;
  createTenant(code: string, name: string): Promise<Tenant>;
  getMember(tenantId: string, memberId: string): Promise<Member | undefined>;
  listMembers(tenantId: string): Promise<Member[]>;
  createMember(tenantId: string, input: { login: string; displayName: string; passwordHash: string | null; tenantRoles: string[] }): Promise<Member>;
  setMemberStatus(tenantId: string, memberId: string, status: Status): Promise<Member | undefined>;
  setMemberTenantRoles(tenantId: string, memberId: string, roles: string[]): Promise<Member | undefined>;
  /** Active members holding tenant_admin. */
  countActiveTenantAdmins(tenantId: string): Promise<number>;
  getSpace(tenantId: string, spaceId: string): Promise<Space | undefined>;
  listSpaces(tenantId: string): Promise<Space[]>;
  createSpace(tenantId: string, name: string): Promise<Space>;
  setSpaceStatus(tenantId: string, spaceId: string, status: Status): Promise<Space | undefined>;
  setSpaceKernel(tenantId: string, spaceId: string, kernelVersion: string): Promise<Space | undefined>;
  spaceRolesOf(tenantId: string, memberId: string): Promise<Map<string, string[]>>;
  listSpaceMembers(tenantId: string, spaceId: string): Promise<SpaceMember[]>;
  putSpaceMember(tenantId: string, spaceId: string, memberId: string, roles: string[]): Promise<SpaceMember>;
}

/** Security-relevant administrative events. Step 2.8 backs this with the tamper-evident audit log. */
export interface AuditSink {
  record(event: { type: string; tenantId: string; actor: string; target: string; before?: unknown; after?: unknown }): Promise<void> | void;
}

const SPACE_ROLE = /^[a-z][a-z0-9_-]{1,31}$/;

export class TenancyService {
  private readonly repo: TenancyRepo;
  private readonly sessions: WebSessionService;
  private readonly credentials: CredentialService;
  private readonly audit: AuditSink;

  constructor(deps: { repo: TenancyRepo; sessions: WebSessionService; credentials: CredentialService; audit: AuditSink }) {
    this.repo = deps.repo;
    this.sessions = deps.sessions;
    this.credentials = deps.credentials;
    this.audit = deps.audit;
  }

  /** Loads the acting principal; disabled or unknown members are not authenticated. */
  async principal(tenantId: string, memberId: string): Promise<Principal & { member: Member }> {
    const member = await this.repo.getMember(tenantId, memberId);
    if (member === undefined || member.status !== 'active') throw new DomainError('unauthenticated', '请重新登录');
    return { tenantId, memberId, platformAdmin: member.platformAdmin, tenantRoles: member.tenantRoles, spaceRoles: await this.repo.spaceRolesOf(tenantId, memberId), member };
  }

  /** Spaces the member belongs to (active only), with their roles. */
  async mySpaces(p: Principal): Promise<(Space & { roles: string[] })[]> {
    const spaces = await this.repo.listSpaces(p.tenantId);
    return spaces.filter((s) => s.status === 'active' && p.spaceRoles.has(s.id)).map((s) => ({ ...s, roles: [...(p.spaceRoles.get(s.id) ?? [])] }));
  }

  async assertCanEnterSpace(p: Principal, spaceId: string): Promise<Space> {
    const space = await this.repo.getSpace(p.tenantId, spaceId);
    if (space === undefined || space.status !== 'active' || !p.spaceRoles.has(spaceId)) throw new DomainError('forbidden', '您不是该空间的成员或空间已停用');
    return space;
  }

  async listTenants(p: Principal): Promise<Tenant[]> {
    authorize(p, 'tenant.list');
    return this.repo.listTenants();
  }

  async createTenant(p: Principal, code: string, name: string): Promise<Tenant> {
    authorize(p, 'tenant.create');
    const tenant = await this.repo.createTenant(code, name);
    await this.audit.record({ type: 'tenant.created', tenantId: tenant.id, actor: p.memberId, target: tenant.id, after: { code, name } });
    return tenant;
  }

  async listMembers(p: Principal): Promise<Member[]> {
    authorize(p, 'member.list');
    return this.repo.listMembers(p.tenantId);
  }

  async createMember(p: Principal, input: { login: string; displayName: string; password?: string; tenantRoles?: string[] }): Promise<Member> {
    authorize(p, 'member.create');
    const roles = input.tenantRoles ?? [];
    authorize(p, 'member.tenant-roles', { grantTenantRoles: roles });
    if (input.password !== undefined && input.password.length < 10) throw new DomainError('invalid', '密码至少 10 个字符');
    const member = await this.repo.createMember(p.tenantId, {
      login: input.login,
      displayName: input.displayName,
      passwordHash: input.password === undefined ? null : await hashPassword(input.password),
      tenantRoles: roles,
    });
    await this.audit.record({ type: 'member.created', tenantId: p.tenantId, actor: p.memberId, target: member.id, after: { login: member.login, tenantRoles: roles } });
    return member;
  }

  /** Platform admins can only be changed by platform admins; the last active tenant admin cannot be removed. */
  private async guardAdminChange(p: Principal, target: Member, removesTenantAdmin: boolean): Promise<void> {
    if (target.platformAdmin && !p.platformAdmin) throw new DomainError('forbidden', '没有权限修改平台管理员');
    if (removesTenantAdmin && target.tenantRoles.includes('tenant_admin') && target.status === 'active' && (await this.repo.countActiveTenantAdmins(p.tenantId)) <= 1) {
      throw new DomainError('invalid', '不能移除最后一个租户管理员');
    }
  }

  async setMemberStatus(p: Principal, memberId: string, status: Status): Promise<Member> {
    authorize(p, 'member.status');
    if (memberId === p.memberId && status === 'disabled') throw new DomainError('invalid', '不能停用自己');
    const target = await this.repo.getMember(p.tenantId, memberId);
    if (target === undefined) throw new DomainError('not-found', '成员不存在');
    await this.guardAdminChange(p, target, status === 'disabled');
    const member = await this.repo.setMemberStatus(p.tenantId, memberId, status);
    if (member === undefined) throw new DomainError('not-found', '成员不存在');
    if (status === 'disabled') {
      // Everything the member holds stops working immediately (AC4c).
      await this.sessions.revokeAllForMember(p.tenantId, memberId);
      await this.credentials.revokeAllForMember(p.tenantId, memberId);
    }
    await this.audit.record({ type: `member.${status === 'active' ? 'enabled' : 'disabled'}`, tenantId: p.tenantId, actor: p.memberId, target: memberId });
    return member;
  }

  async setMemberTenantRoles(p: Principal, memberId: string, roles: string[]): Promise<Member> {
    authorize(p, 'member.tenant-roles', { grantTenantRoles: roles });
    const before = await this.repo.getMember(p.tenantId, memberId);
    if (before === undefined) throw new DomainError('not-found', '成员不存在');
    await this.guardAdminChange(p, before, !roles.includes('tenant_admin'));
    const member = await this.repo.setMemberTenantRoles(p.tenantId, memberId, roles);
    await this.audit.record({ type: 'member.tenant-roles', tenantId: p.tenantId, actor: p.memberId, target: memberId, before: before.tenantRoles, after: roles });
    return member!;
  }

  async listSpaces(p: Principal): Promise<Space[]> {
    authorize(p, 'space.list-all');
    return this.repo.listSpaces(p.tenantId);
  }

  async createSpace(p: Principal, name: string): Promise<Space> {
    authorize(p, 'space.create');
    const space = await this.repo.createSpace(p.tenantId, name);
    await this.audit.record({ type: 'space.created', tenantId: p.tenantId, actor: p.memberId, target: space.id, after: { name } });
    return space;
  }

  async setSpaceStatus(p: Principal, spaceId: string, status: Status): Promise<Space> {
    authorize(p, 'space.status', { spaceId });
    const space = await this.repo.setSpaceStatus(p.tenantId, spaceId, status);
    if (space === undefined) throw new DomainError('not-found', '空间不存在');
    await this.audit.record({ type: `space.${status === 'active' ? 'enabled' : 'disabled'}`, tenantId: p.tenantId, actor: p.memberId, target: spaceId });
    return space;
  }

  /** Caller validates the version against the kernel registry (SessionService.assertKernelVersion). */
  async setSpaceKernel(p: Principal, spaceId: string, kernelVersion: string): Promise<Space> {
    authorize(p, 'space.kernel');
    const before = await this.repo.getSpace(p.tenantId, spaceId);
    if (before === undefined) throw new DomainError('not-found', '空间不存在');
    const space = (await this.repo.setSpaceKernel(p.tenantId, spaceId, kernelVersion))!;
    await this.audit.record({ type: 'space.kernel', tenantId: p.tenantId, actor: p.memberId, target: spaceId, before: before.kernelVersion ?? null, after: kernelVersion });
    return space;
  }

  /** Internal (no principal): spaces of a tenant, for route reconciliation and session config. */
  spacesOf(tenantId: string): Promise<Space[]> {
    return this.repo.listSpaces(tenantId);
  }

  async listSpaceMembers(p: Principal, spaceId: string): Promise<SpaceMember[]> {
    authorize(p, 'space.members.read', { spaceId });
    return this.repo.listSpaceMembers(p.tenantId, spaceId);
  }

  async putSpaceMember(p: Principal, spaceId: string, memberId: string, roles: string[]): Promise<SpaceMember> {
    authorize(p, 'space.members.manage', { spaceId });
    if (roles.length === 0 || !roles.every((r) => SPACE_ROLE.test(r))) throw new DomainError('invalid', '空间角色格式不正确');
    if ((await this.repo.getSpace(p.tenantId, spaceId)) === undefined) throw new DomainError('not-found', '空间不存在');
    if ((await this.repo.getMember(p.tenantId, memberId)) === undefined) throw new DomainError('not-found', '成员不存在');
    const result = await this.repo.putSpaceMember(p.tenantId, spaceId, memberId, roles);
    await this.audit.record({ type: 'space.member-roles', tenantId: p.tenantId, actor: p.memberId, target: `${spaceId}/${memberId}`, after: roles });
    return result;
  }
}
