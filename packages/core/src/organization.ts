// Spec 057 P0 (hospital edition, prototype period; user decisions 2026-11-30): the org tree (院区 / 系统 / 科室 / 病区),
// members' unit and title, space kinds and hierarchy (机构 / 科室 / 团队), and member-created team spaces behind a tenant
// switch (REQ-TEN-001 as amended). A team space's data scope is fixed to "own", it gets no data plugins (database guards,
// migration 0071) and it never changes kind. Whatever is uncertain is refused.
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { authorize, type Principal } from './authz.ts';
import { DomainError } from './errors.ts';

export const ORG_UNIT_KINDS = ['campus', 'division', 'department', 'ward'] as const;
export type OrgUnitKind = (typeof ORG_UNIT_KINDS)[number];
export const SPACE_KINDS = ['general', 'institution', 'department', 'team'] as const;
export type SpaceKind = (typeof SPACE_KINDS)[number];

export interface OrgUnit {
  id: string;
  tenantId: string;
  parentId: string | null;
  kind: OrgUnitKind;
  name: string;
  code: string | null;
  sortOrder: number;
}

export interface OrgUnitInput {
  parentId: string | null;
  kind: OrgUnitKind;
  name: string;
  code: string | null;
  sortOrder: number;
}

/** Where a space sits: kind, parent space and bound org unit. */
export interface SpacePlacement {
  kind: SpaceKind;
  parentId: string | null;
  orgUnitId: string | null;
}

/** The member and space fields this module reads (TenancyService instantiates it with its own Member / Space). */
export interface OrgMemberLike {
  id: string;
  status: string;
  orgUnitId?: string | null;
  title?: string | null;
}
export interface OrgSpaceLike {
  id: string;
  name: string;
  status: string;
  kind?: SpaceKind;
  parentId?: string | null;
}

/** Storage port of the org tree, member profiles, team spaces and the tenant switch (part of TenancyRepo). */
export interface OrganizationRepo<M extends OrgMemberLike, S extends OrgSpaceLike> {
  getMember(tenantId: string, memberId: string): Promise<M | undefined>;
  getSpace(tenantId: string, spaceId: string): Promise<S | undefined>;
  /** Without a placement: a general space. */
  createSpace(tenantId: string, name: string, placement?: SpacePlacement & { createdBy: string | null }): Promise<S>;
  putSpaceMember(tenantId: string, spaceId: string, memberId: string, roles: string[]): Promise<unknown>;
  /** Name, kind, parent and org unit of a space; undefined when missing. */
  updateSpacePlacement(tenantId: string, spaceId: string, input: SpacePlacement & { name: string }): Promise<S | undefined>;
  /** Another department space bound to the unit, if any. */
  departmentSpaceOf(tenantId: string, orgUnitId: string): Promise<S | undefined>;
  /** Team spaces created by the member (any status). */
  countTeamSpacesCreatedBy(tenantId: string, memberId: string): Promise<number>;
  /** Org units of the tenant (the whole tree; one hospital is small). */
  listOrgUnits(tenantId: string): Promise<OrgUnit[]>;
  getOrgUnit(tenantId: string, unitId: string): Promise<OrgUnit | undefined>;
  createOrgUnit(tenantId: string, input: OrgUnitInput): Promise<OrgUnit>;
  updateOrgUnit(tenantId: string, unitId: string, input: OrgUnitInput): Promise<OrgUnit | undefined>;
  /** 'in-use': children, members or a bound space refer to it. */
  deleteOrgUnit(tenantId: string, unitId: string): Promise<'deleted' | 'not-found' | 'in-use'>;
  setMemberProfile(tenantId: string, memberId: string, input: { orgUnitId: string | null; title: string | null }): Promise<M | undefined>;
  /** The tenant switch for member-created team spaces (default off). */
  teamSpacesAllowed(tenantId: string): Promise<boolean>;
  /** Sets the switch; returns the previous value. */
  setTeamSpacesAllowed(tenantId: string, allowed: boolean): Promise<boolean>;
  /**
   * Inside the caller's transaction: share-locks the tenant row (a concurrent switch change waits), serialises the
   * member's team-space creations, and returns the switch.
   */
  beginTeamSpaceCreation(tenantId: string, memberId: string): Promise<boolean>;
}

/** Depth cap of the org tree (also the database trigger's). */
export const ORG_MAX_DEPTH = 6;
/** Team spaces one member may have created (active or not); a bound against self-service sprawl. */
export const TEAM_SPACES_PER_MEMBER = 10;

const UNIT_CODE = /^[A-Za-z0-9._-]{1,32}$/;
const MEMBER_TITLE_MAX = 30;

const invalid = (message: string, publicCode: string) => new DomainError('invalid', message, { publicCode });

/** Structural checks of a unit input (names trimmed by the caller). */
export function orgUnitProblem(i: OrgUnitInput): string | undefined {
  if (!(ORG_UNIT_KINDS as readonly string[]).includes(i.kind)) return '组织单元类型无效';
  if (i.name.length < 1 || i.name.length > 50) return '组织单元名称应为 1–50 个字符';
  if (i.code !== null && !UNIT_CODE.test(i.code)) return '院内编码只能包含字母、数字、点、下划线或连字符（至多 32 个）';
  if (!Number.isInteger(i.sortOrder) || i.sortOrder < 0 || i.sortOrder > 9999) return '排序应为 0–9999 的整数';
  return undefined;
}

/**
 * Whether placing `unitId` under `parentId` keeps the tree acyclic and within the depth cap. `units` is the tenant's
 * whole tree (small: one hospital). An unknown parent is a problem (fail closed).
 */
export function orgParentProblem(units: readonly OrgUnit[], unitId: string | undefined, parentId: string | null): string | undefined {
  if (parentId === null) return unitId === undefined || 1 + subtreeHeight(units, unitId) <= ORG_MAX_DEPTH ? undefined : `组织架构至多 ${ORG_MAX_DEPTH} 级`;
  const byId = new Map(units.map((u) => [u.id, u]));
  if (!byId.has(parentId)) return '上级组织单元不存在';
  let parentDepth = 0;
  for (let at: string | null = parentId; at !== null; at = byId.get(at)?.parentId ?? null) {
    if (at === unitId) return '不能把组织单元移到它自己的下级';
    if (++parentDepth >= ORG_MAX_DEPTH) return `组织架构至多 ${ORG_MAX_DEPTH} 级`;
  }
  // Levels from the root to the deepest node of the placed unit's own subtree.
  const below = unitId === undefined ? 0 : subtreeHeight(units, unitId);
  return parentDepth + 1 + below > ORG_MAX_DEPTH ? `组织架构至多 ${ORG_MAX_DEPTH} 级` : undefined;
}

function subtreeHeight(units: readonly OrgUnit[], id: string, guard = 0): number {
  if (guard > 16) return 16;
  const kids = units.filter((u) => u.parentId === id);
  return kids.length === 0 ? 0 : 1 + Math.max(...kids.map((k) => subtreeHeight(units, k.id, guard + 1)));
}

/**
 * The kind rules of a space placement (the database repeats them, migration 0070): general — no parent, no unit;
 * institution — no parent, unit optional; department — unit required, parent an institution or none; team — no unit,
 * parent an institution or a department or none.
 */
export function placementProblem(p: SpacePlacement, parent: Pick<OrgSpaceLike, 'kind' | 'status'> | undefined | null): string | undefined {
  if (!(SPACE_KINDS as readonly string[]).includes(p.kind)) return '空间类型无效';
  if (p.parentId !== null && (parent === undefined || parent === null)) return '上级空间不存在';
  const parentKind = parent?.kind ?? 'general';
  switch (p.kind) {
    case 'general':
      return p.parentId !== null || p.orgUnitId !== null ? '未分类空间不设上级与组织单元' : undefined;
    case 'institution':
      return p.parentId !== null ? '机构空间没有上级空间' : undefined;
    case 'department':
      if (p.orgUnitId === null) return '科室空间须绑定组织单元';
      return p.parentId !== null && parentKind !== 'institution' ? '科室空间的上级只能是机构空间' : undefined;
    case 'team':
      if (p.orgUnitId !== null) return '团队空间不绑定组织单元';
      return p.parentId !== null && parentKind !== 'institution' && parentKind !== 'department' ? '团队空间的上级只能是机构或科室空间' : undefined;
    default:
      return '空间类型无效';
  }
}

/** Kind changes allowed in the console: never into or out of `team` (its data boundary is fixed at creation). */
export const kindChangeAllowed = (from: SpaceKind, to: SpaceKind): boolean => from === to || (from !== 'team' && to !== 'team');

/**
 * Spec 057 decision 4: a team space's stored configuration keeps the scope at "own", break-glass off and grant requests
 * closed (the database check spaces_team_config repeats it). Returns the offending keys.
 */
export function teamConfigProblems(config: { defaultScope?: unknown; breakGlassMaxMinutes?: unknown; grantRequestsAllowed?: unknown; toolAllowlist?: unknown; authoringToolAllowlist?: unknown }): string[] {
  const out: string[] = [];
  if ((config.defaultScope ?? 'own') !== 'own') out.push('defaultScope');
  if ((config.breakGlassMaxMinutes ?? 0) !== 0) out.push('breakGlassMaxMinutes');
  if ((config.grantRequestsAllowed ?? false) !== false) out.push('grantRequestsAllowed');
  // Security review H1: connector (data) tools are opened per role through the allow lists — none in a team space.
  const tools = config.toolAllowlist ?? {};
  if (typeof tools !== 'object' || tools === null || Object.values(tools).some((v) => !Array.isArray(v) || v.length > 0)) out.push('toolAllowlist');
  const authoring = config.authoringToolAllowlist ?? [];
  if (!Array.isArray(authoring) || authoring.length > 0) out.push('authoringToolAllowlist');
  return out;
}

export const spaceKindOf = (s: Pick<OrgSpaceLike, 'kind'>): SpaceKind => s.kind ?? 'general';

/** Org tree, member profiles, the team-space switch and member-created team spaces (TenancyService.org). */
export class OrganizationService<M extends OrgMemberLike = OrgMemberLike, S extends OrgSpaceLike = OrgSpaceLike> {
  private readonly repo: OrganizationRepo<M, S>;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;

  constructor(deps: { repo: OrganizationRepo<M, S>; audit: AuditSink; tx?: Transactor }) {
    this.repo = deps.repo;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
  }

  async listUnits(p: Principal): Promise<OrgUnit[]> {
    authorize(p, 'org.read');
    return this.repo.listOrgUnits(p.tenantId);
  }

  private normalise(i: OrgUnitInput): OrgUnitInput {
    const out = { ...i, name: i.name.trim(), code: i.code === null || i.code.trim() === '' ? null : i.code.trim() };
    const problem = orgUnitProblem(out);
    if (problem !== undefined) throw invalid(problem, 'org-unit-invalid');
    return out;
  }

  async createUnit(p: Principal, input: OrgUnitInput): Promise<OrgUnit> {
    authorize(p, 'org.manage');
    const i = this.normalise(input);
    return this.tx.inTenant(p.tenantId, async () => {
      const problem = orgParentProblem(await this.repo.listOrgUnits(p.tenantId), undefined, i.parentId);
      if (problem !== undefined) throw invalid(problem, 'org-unit-invalid');
      const unit = await this.repo.createOrgUnit(p.tenantId, i);
      await this.audit.record({ type: 'org-unit.created', tenantId: p.tenantId, actor: p.memberId, target: unit.id, after: { parentId: unit.parentId, kind: unit.kind, name: unit.name } });
      return unit;
    });
  }

  async updateUnit(p: Principal, unitId: string, input: OrgUnitInput): Promise<OrgUnit> {
    authorize(p, 'org.manage');
    const i = this.normalise(input);
    return this.tx.inTenant(p.tenantId, async () => {
      const units = await this.repo.listOrgUnits(p.tenantId);
      const before = units.find((u) => u.id === unitId);
      if (before === undefined) throw new DomainError('not-found', '组织单元不存在');
      const problem = orgParentProblem(units, before.id, i.parentId);
      if (problem !== undefined) throw invalid(problem, 'org-unit-invalid');
      const unit = (await this.repo.updateOrgUnit(p.tenantId, before.id, i))!;
      await this.audit.record({ type: 'org-unit.updated', tenantId: p.tenantId, actor: p.memberId, target: unit.id, before: { parentId: before.parentId, kind: before.kind, name: before.name }, after: { parentId: unit.parentId, kind: unit.kind, name: unit.name } });
      return unit;
    });
  }

  async deleteUnit(p: Principal, unitId: string): Promise<void> {
    authorize(p, 'org.manage');
    await this.tx.inTenant(p.tenantId, async () => {
      const r = await this.repo.deleteOrgUnit(p.tenantId, unitId);
      if (r === 'not-found') throw new DomainError('not-found', '组织单元不存在');
      if (r === 'in-use') throw new DomainError('conflict', '该组织单元下还有下级单元、成员或绑定的科室空间，请先移走', { publicCode: 'org-unit-in-use' });
      await this.audit.record({ type: 'org-unit.deleted', tenantId: p.tenantId, actor: p.memberId, target: unitId });
    });
  }

  /** A member's unit and title (`null` clears either). */
  async setMemberProfile(p: Principal, memberId: string, input: { orgUnitId: string | null; title: string | null }): Promise<M> {
    authorize(p, 'org.manage');
    const title = input.title === null || input.title.trim() === '' ? null : input.title.trim();
    if (title !== null && [...title].length > MEMBER_TITLE_MAX) throw invalid(`职称至多 ${MEMBER_TITLE_MAX} 个字符`, 'member-profile-invalid');
    return this.tx.inTenant(p.tenantId, async () => {
      const before = await this.repo.getMember(p.tenantId, memberId);
      if (before === undefined) throw new DomainError('not-found', '成员不存在');
      if (input.orgUnitId !== null && (await this.repo.getOrgUnit(p.tenantId, input.orgUnitId)) === undefined) throw invalid('组织单元不存在', 'member-profile-invalid');
      const member = (await this.repo.setMemberProfile(p.tenantId, before.id, { orgUnitId: input.orgUnitId, title }))!;
      // The title is the member's job title (L2): the audit row says that it changed, not what it says.
      await this.audit.record({ type: 'member.profile', tenantId: p.tenantId, actor: p.memberId, target: member.id, before: { orgUnitId: before.orgUnitId ?? null }, after: { orgUnitId: member.orgUnitId ?? null, titleChanged: (before.title ?? null) !== title } });
      return member;
    });
  }

  async teamSpacesSetting(p: Principal): Promise<boolean> {
    authorize(p, 'org.read');
    return this.repo.teamSpacesAllowed(p.tenantId);
  }

  async setTeamSpacesSetting(p: Principal, allowed: boolean): Promise<boolean> {
    authorize(p, 'org.manage');
    return this.tx.inTenant(p.tenantId, async () => {
      const before = await this.repo.setTeamSpacesAllowed(p.tenantId, allowed);
      await this.audit.record({ type: 'tenant.team-spaces-changed', tenantId: p.tenantId, actor: p.memberId, target: p.tenantId, before: { allowed: before }, after: { allowed } });
      return allowed;
    });
  }

  /** For GET /api/me: the member's own unit (id and name) and whether they may create team spaces. */
  async meExtras(p: Principal & { member: OrgMemberLike }): Promise<{ orgUnit: { id: string; name: string } | null; teamSpacesAllowed: boolean }> {
    const unitId = p.member.orgUnitId ?? null;
    const [unit, allowed] = await Promise.all([unitId === null ? undefined : this.repo.getOrgUnit(p.tenantId, unitId), this.repo.teamSpacesAllowed(p.tenantId)]);
    return { orgUnit: unit === undefined ? null : { id: unit.id, name: unit.name }, teamSpacesAllowed: allowed };
  }

  /**
   * Spec 057 decision 4 (REQ-TEN-001 amended): an active member creates a team space when the tenant switch is on. The
   * creator becomes its space owner; its configuration is the default (scope "own", break-glass off, no grant requests);
   * the parent, when given, is an active institution or department space the member regularly belongs to.
   */
  async createTeamSpace(p: Principal, input: { name: string; parentId: string | null }): Promise<S> {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 100) throw invalid('空间名称应为 1–100 个字符', 'space-name-invalid');
    return this.tx.inTenant(p.tenantId, async () => {
      // Inside the transaction, with the tenant row share-locked and the member's creations serialised (security review
      // L3): a switch turned off concurrently and the per-member limit both hold.
      if (!(await this.repo.beginTeamSpaceCreation(p.tenantId, p.memberId))) throw new DomainError('forbidden', '本租户未开放成员自建团队空间', { publicCode: 'team-spaces-disabled' });
      const member = await this.repo.getMember(p.tenantId, p.memberId);
      if (member === undefined || member.status !== 'active') throw new DomainError('forbidden', '没有权限执行该操作');
      // Separation of duties (security review L5): an auditor does not run a space of their own.
      if (p.tenantRoles.includes('auditor')) throw new DomainError('forbidden', '审计员不能自建团队空间', { publicCode: 'team-spaces-disabled' });
      if ((await this.repo.countTeamSpacesCreatedBy(p.tenantId, member.id)) >= TEAM_SPACES_PER_MEMBER) {
        throw new DomainError('conflict', `每位成员至多创建 ${TEAM_SPACES_PER_MEMBER} 个团队空间`, { publicCode: 'team-space-limit' });
      }
      let parent: S | undefined;
      if (input.parentId !== null) {
        parent = await this.repo.getSpace(p.tenantId, input.parentId);
        // Not a member, missing, disabled or the wrong kind: one answer (no existence oracle for other spaces).
        if (parent === undefined || parent.status !== 'active' || p.memberships === undefined || !p.memberships.has(parent.id) || placementProblem({ kind: 'team', parentId: parent.id, orgUnitId: null }, parent) !== undefined) {
          throw invalid('上级空间须是您所在的机构或科室空间', 'space-parent-invalid');
        }
      }
      const space = await this.repo.createSpace(p.tenantId, name, { kind: 'team', parentId: parent?.id ?? null, orgUnitId: null, createdBy: member.id });
      await this.repo.putSpaceMember(p.tenantId, space.id, member.id, ['space_owner', 'member']);
      await this.audit.record({ type: 'space.created', tenantId: p.tenantId, actor: p.memberId, target: space.id, after: { name, kind: 'team', parentId: space.parentId ?? null, selfService: true } });
      await this.audit.record({ type: 'space.member-roles', tenantId: p.tenantId, actor: p.memberId, target: `${space.id}/${member.id}`, after: ['space_owner', 'member'] });
      return space;
    });
  }
}
