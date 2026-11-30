// Spec 057 P0 (hospital edition): org tree, member profiles, space kinds and hierarchy, member-created team spaces behind
// the tenant switch, and the fixed data boundary of team spaces. Synthetic data only.
import { testSuite } from '@guling/crypto';
import { describe, expect, it } from 'vitest';
import {
  ConsoleService,
  CredentialService,
  DEFAULT_SPACE_CONFIG,
  TEAM_SPACES_PER_MEMBER,
  TenancyService,
  WebSessionService,
  can,
  kindChangeAllowed,
  orgParentProblem,
  placementProblem,
  teamConfigProblems,
  type AuditEvent,
  type OrgUnit,
  type Principal,
  type SpaceConfig,
} from '../src/index.ts';
import { MemoryCredentialStore, MemoryWebSessionStore } from './fakes.ts';
import { MemoryTenancy } from './tenancy-fake.ts';

const T = 't1';
const admin: Principal = { tenantId: T, memberId: 'admin', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map(), memberships: new Set() };
const auditor: Principal = { ...admin, memberId: 'aud', tenantRoles: ['auditor'] };
const platformOnly: Principal = { ...admin, memberId: 'pa', tenantRoles: [], platformAdmin: true };

function setup() {
  const repo = new MemoryTenancy();
  const events: AuditEvent[] = [];
  const svc = new TenancyService({ suite: testSuite(), repo, sessions: new WebSessionService(new MemoryWebSessionStore(), undefined, testSuite()), credentials: new CredentialService(new MemoryCredentialStore(), testSuite()), audit: { record: (e) => void events.push(e) } });
  repo.members.set('doc', { id: 'doc', tenantId: T, login: 'doc', displayName: '医生（合成）', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false });
  /** A member principal from the repo's current memberships (as TenancyService.principal builds it). */
  const member = async (id = 'doc'): Promise<Principal> => {
    const a = await repo.spaceAccessOf(T, id);
    return { tenantId: T, memberId: id, platformAdmin: false, tenantRoles: [], spaceRoles: a.roles, memberships: a.memberships, ...(a.teamSpaces ? { teamSpaces: a.teamSpaces } : {}) };
  };
  return { repo, svc, events, member };
}

const cfg = (over: Partial<SpaceConfig>): SpaceConfig => ({ ...DEFAULT_SPACE_CONFIG, ...over });
const unit = (id: string, parentId: string | null): OrgUnit => ({ id, tenantId: T, parentId, kind: 'department', name: id, code: null, sortOrder: 0 });

describe('REQ-TEN-001 组织架构（规格 057）', () => {
  it('REQ-TEN-001 组织单元不能成环，至多 6 级（含被移动单元的下级）', () => {
    const chain = [unit('a', null), unit('b', 'a'), unit('c', 'b'), unit('d', 'c'), unit('e', 'd'), unit('f', 'e')];
    expect(orgParentProblem(chain, undefined, 'e')).toBeUndefined(); // new unit at level 6
    expect(orgParentProblem(chain, undefined, 'f')).toMatch(/至多 6 级/); // level 7
    expect(orgParentProblem(chain, 'a', 'c')).toMatch(/自己的下级/);
    expect(orgParentProblem(chain, 'c', 'c')).toMatch(/自己的下级/);
    expect(orgParentProblem(chain, undefined, 'missing')).toMatch(/不存在/);
    // Moving b (with 4 levels below it) under a sibling root's child would exceed the cap.
    const two = [...chain, unit('x', null), unit('y', 'x')];
    expect(orgParentProblem(two, 'b', 'y')).toMatch(/至多 6 级/);
    expect(orgParentProblem(two, 'e', 'y')).toBeUndefined();
  });

  it('REQ-TEN-002 只有租户管理员能维护组织架构；审计员只读；平台身份不授予', async () => {
    const { svc } = setup();
    expect(can(admin, 'org.manage')).toBe(true);
    expect(can(auditor, 'org.manage')).toBe(false);
    expect(can(auditor, 'org.read')).toBe(true);
    expect(can(platformOnly, 'org.read')).toBe(false);
    expect(can(platformOnly, 'space.placement')).toBe(false);
    await expect(svc.org.createUnit(auditor, { parentId: null, kind: 'division', name: '内科', code: null, sortOrder: 0 })).rejects.toMatchObject({ status: 403 });
    await expect(svc.org.listUnits(platformOnly)).rejects.toMatchObject({ status: 403 });
    expect(await svc.org.listUnits(auditor)).toEqual([]);
  });

  it('REQ-TEN-001 新建、移动与删除组织单元并写审计；被引用的单元不能删除', async () => {
    const { svc, events } = setup();
    const neike = await svc.org.createUnit(admin, { parentId: null, kind: 'division', name: ' 内科 ', code: 'NK', sortOrder: 1 });
    expect(neike.name).toBe('内科');
    const xnk = await svc.org.createUnit(admin, { parentId: neike.id, kind: 'department', name: '心内科', code: null, sortOrder: 0 });
    await expect(svc.org.updateUnit(admin, neike.id, { parentId: xnk.id, kind: 'division', name: '内科', code: 'NK', sortOrder: 1 })).rejects.toMatchObject({ status: 400, publicCode: 'org-unit-invalid' });
    await expect(svc.org.createUnit(admin, { parentId: null, kind: 'division', name: '外科', code: 'bad code!', sortOrder: 0 })).rejects.toMatchObject({ publicCode: 'org-unit-invalid' });
    await expect(svc.org.deleteUnit(admin, neike.id)).rejects.toMatchObject({ status: 409, publicCode: 'org-unit-in-use' });
    await svc.org.deleteUnit(admin, xnk.id);
    await expect(svc.org.deleteUnit(admin, xnk.id)).rejects.toMatchObject({ status: 404 });
    expect(events.map((e) => e.type)).toEqual(['org-unit.created', 'org-unit.created', 'org-unit.deleted']);
  });

  it('REQ-TEN-002 成员的组织单元与职称：审计只记单元 id 与职称是否改变，不记职称本身', async () => {
    const { svc, events } = setup();
    const u = await svc.org.createUnit(admin, { parentId: null, kind: 'department', name: '心内科', code: null, sortOrder: 0 });
    const m = await svc.org.setMemberProfile(admin, 'doc', { orgUnitId: u.id, title: ' 主治医师 ' });
    expect(m).toMatchObject({ orgUnitId: u.id, title: '主治医师' });
    const row = events.at(-1)!;
    expect(row).toMatchObject({ type: 'member.profile', target: 'doc', after: { orgUnitId: u.id, titleChanged: true } });
    expect(JSON.stringify(row)).not.toContain('主治医师');
    await expect(svc.org.setMemberProfile(admin, 'doc', { orgUnitId: 'missing', title: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.org.setMemberProfile(admin, 'doc', { orgUnitId: null, title: '职'.repeat(31) })).rejects.toMatchObject({ status: 400 });
    await expect(svc.org.setMemberProfile(admin, 'nobody', { orgUnitId: null, title: null })).rejects.toMatchObject({ status: 404 });
    await expect(svc.org.setMemberProfile(auditor, 'doc', { orgUnitId: null, title: null })).rejects.toMatchObject({ status: 403 });
  });
});

describe('REQ-TEN-001 空间类型与层级（规格 057）', () => {
  it('REQ-TEN-001 类型规则：科室须绑定单元、上级只能是机构；团队不绑单元、上级是机构或科室；机构无上级', () => {
    const inst = { kind: 'institution' as const, status: 'active' as const };
    const dept = { kind: 'department' as const, status: 'active' as const };
    const team = { kind: 'team' as const, status: 'active' as const };
    expect(placementProblem({ kind: 'department', parentId: null, orgUnitId: null }, null)).toMatch(/绑定组织单元/);
    expect(placementProblem({ kind: 'department', parentId: 'p', orgUnitId: 'u' }, inst)).toBeUndefined();
    expect(placementProblem({ kind: 'department', parentId: 'p', orgUnitId: 'u' }, dept)).toMatch(/机构空间/);
    expect(placementProblem({ kind: 'team', parentId: 'p', orgUnitId: null }, dept)).toBeUndefined();
    expect(placementProblem({ kind: 'team', parentId: 'p', orgUnitId: null }, team)).toMatch(/机构或科室/);
    expect(placementProblem({ kind: 'team', parentId: null, orgUnitId: 'u' }, null)).toMatch(/不绑定/);
    expect(placementProblem({ kind: 'institution', parentId: 'p', orgUnitId: null }, inst)).toMatch(/没有上级/);
    expect(placementProblem({ kind: 'general', parentId: 'p', orgUnitId: null }, inst)).toMatch(/未分类/);
    expect(placementProblem({ kind: 'team', parentId: 'p', orgUnitId: null }, undefined)).toMatch(/不存在/);
    expect(kindChangeAllowed('general', 'department')).toBe(true);
    expect(kindChangeAllowed('team', 'department')).toBe(false);
    expect(kindChangeAllowed('institution', 'team')).toBe(false);
  });

  it('REQ-TEN-001 控制台建空间带类型与层级；一个组织单元至多一个科室空间；团队与其他类型不能互转', async () => {
    const { svc, events } = setup();
    const u = await svc.org.createUnit(admin, { parentId: null, kind: 'department', name: '心内科', code: null, sortOrder: 0 });
    const inst = await svc.createSpace(admin, '演示医院', { kind: 'institution', parentId: null, orgUnitId: null });
    const dept = await svc.createSpace(admin, '心内科', { kind: 'department', parentId: inst.id, orgUnitId: u.id });
    expect(dept).toMatchObject({ kind: 'department', parentId: inst.id, orgUnitId: u.id });
    expect(events.at(-1)).toMatchObject({ type: 'space.created', after: { kind: 'department', parentId: inst.id, orgUnitId: u.id } });
    await expect(svc.createSpace(admin, '心内科二', { kind: 'department', parentId: null, orgUnitId: u.id })).rejects.toMatchObject({ status: 409, publicCode: 'org-unit-bound' });
    await expect(svc.createSpace(admin, '无单元科室', { kind: 'department', parentId: null, orgUnitId: null })).rejects.toMatchObject({ status: 400, publicCode: 'space-placement-invalid' });
    const general = await svc.createSpace(admin, '旧空间');
    expect(general.kind).toBe('general');
    // Classify an existing space; a team space never changes kind and nothing becomes one.
    const team = await svc.createSpace(admin, '心衰小组', { kind: 'team', parentId: dept.id, orgUnitId: null });
    await expect(svc.setSpacePlacement(admin, team.id, { name: '心衰小组', kind: 'department', parentId: null, orgUnitId: u.id })).rejects.toMatchObject({ publicCode: 'space-placement-invalid' });
    await expect(svc.setSpacePlacement(admin, general.id, { name: '旧空间', kind: 'team', parentId: null, orgUnitId: null })).rejects.toMatchObject({ publicCode: 'space-placement-invalid' });
    // A department with a team under it cannot become general (the team's parent would no longer fit).
    await expect(svc.setSpacePlacement(admin, dept.id, { name: '心内科', kind: 'institution', parentId: null, orgUnitId: u.id })).resolves.toMatchObject({ kind: 'institution' });
    await expect(svc.setSpacePlacement(admin, dept.id, { name: '心内科', kind: 'general', parentId: null, orgUnitId: null })).rejects.toMatchObject({ status: 409, publicCode: 'space-has-children' });
    await expect(svc.setSpacePlacement(admin, inst.id, { name: '演示医院', kind: 'institution', parentId: inst.id, orgUnitId: null })).rejects.toMatchObject({ publicCode: 'space-placement-invalid' });
    const placed = await svc.setSpacePlacement(admin, general.id, { name: ' 内科病区 ', kind: 'institution', parentId: null, orgUnitId: null });
    expect(placed).toMatchObject({ name: '内科病区', kind: 'institution' });
    expect(events.at(-1)).toMatchObject({ type: 'space.placement', before: { kind: 'general' }, after: { kind: 'institution' } });
    await expect(svc.setSpacePlacement(auditor, general.id, { name: 'x', kind: 'general', parentId: null, orgUnitId: null })).rejects.toMatchObject({ status: 403 });
  });
});

describe('REQ-TEN-001 成员自建团队空间（规格 057 决定 4）', () => {
  it('REQ-TEN-001 租户开关缺省关：成员建团队空间 403；开关只有租户管理员能改并写审计', async () => {
    const { svc, events, member } = setup();
    await expect(svc.org.createTeamSpace(await member(), { name: '心衰随访小组', parentId: null })).rejects.toMatchObject({ status: 403, publicCode: 'team-spaces-disabled' });
    await expect(svc.org.setTeamSpacesSetting(await member(), true)).rejects.toMatchObject({ status: 403 });
    await expect(svc.org.setTeamSpacesSetting(auditor, true)).rejects.toMatchObject({ status: 403 });
    expect(await svc.org.setTeamSpacesSetting(admin, true)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'tenant.team-spaces-changed', before: { allowed: false }, after: { allowed: true } });
  });

  it('REQ-TEN-001 打开后成员建团队空间：本人为空间负责人，配置为缺省（本人负责、无紧急访问与临时授权），审计 selfService', async () => {
    const { svc, repo, events, member } = setup();
    repo.teamSwitch = true;
    const team = await svc.org.createTeamSpace(await member(), { name: ' 心衰随访小组 ', parentId: null });
    expect(team).toMatchObject({ name: '心衰随访小组', kind: 'team', parentId: null, orgUnitId: null, createdBy: 'doc' });
    expect(repo.roles.get(`${team.id}/doc`)).toEqual(['space_owner', 'member']);
    expect(events.map((e) => e.type)).toEqual(['space.created', 'space.member-roles']);
    expect(events[0]).toMatchObject({ actor: 'doc', after: { kind: 'team', selfService: true } });
    expect(teamConfigProblems({})).toEqual([]);
    await expect(svc.org.createTeamSpace(await member(), { name: '   ', parentId: null })).rejects.toMatchObject({ status: 400 });
  });

  it('REQ-TEN-001 上级须是本人以正式成员身份所在的机构或科室空间（不区分不存在与无权）', async () => {
    const { svc, repo, member } = setup();
    repo.teamSwitch = true;
    const u = await svc.org.createUnit(admin, { parentId: null, kind: 'department', name: '心内科', code: null, sortOrder: 0 });
    const dept = await svc.createSpace(admin, '心内科', { kind: 'department', parentId: null, orgUnitId: u.id });
    const other = await svc.createSpace(admin, '他科', { kind: 'institution', parentId: null, orgUnitId: null });
    const generalSpace = await svc.createSpace(admin, '旧空间');
    await svc.putSpaceMember(admin, dept.id, 'doc', ['member']);
    await svc.putSpaceMember(admin, generalSpace.id, 'doc', ['member']);
    for (const parentId of [other.id, generalSpace.id, 'missing']) {
      await expect(svc.org.createTeamSpace(await member(), { name: `小组-${parentId}`, parentId })).rejects.toMatchObject({ status: 400, publicCode: 'space-parent-invalid' });
    }
    // A grant-only principal (no regular membership) is refused too.
    const grantOnly: Principal = { ...(await member()), memberships: new Set() };
    await expect(svc.org.createTeamSpace(grantOnly, { name: '小组甲', parentId: dept.id })).rejects.toMatchObject({ publicCode: 'space-parent-invalid' });
    await svc.setSpaceStatus(admin, dept.id, 'disabled');
    await expect(svc.org.createTeamSpace(await member(), { name: '小组乙', parentId: dept.id })).rejects.toMatchObject({ publicCode: 'space-parent-invalid' });
    await svc.setSpaceStatus(admin, dept.id, 'active');
    await expect(svc.org.createTeamSpace(await member(), { name: '小组丙', parentId: dept.id })).resolves.toMatchObject({ kind: 'team', parentId: dept.id });
  });

  it(`REQ-TEN-001 每位成员至多 ${TEAM_SPACES_PER_MEMBER} 个团队空间；停用的成员不能建`, async () => {
    const { svc, repo, member } = setup();
    repo.teamSwitch = true;
    for (let i = 0; i < TEAM_SPACES_PER_MEMBER; i++) await svc.org.createTeamSpace(await member(), { name: `小组${i}`, parentId: null });
    await expect(svc.org.createTeamSpace(await member(), { name: '再多一个', parentId: null })).rejects.toMatchObject({ status: 409, publicCode: 'team-space-limit' });
    repo.members.set('gone', { id: 'gone', tenantId: T, login: 'gone', displayName: '停用（合成）', tenantRoles: [], platformAdmin: false, status: 'disabled', ssoEnabled: false });
    await expect(svc.org.createTeamSpace(await member('gone'), { name: '停用者的小组', parentId: null })).rejects.toMatchObject({ status: 403 });
  });

  it('REQ-TEN-002 团队空间的负责人只有创建者：不能再指定负责人或开发者，只能加状态正常的成员；不能创作、审核插件，不因此读模型目录', async () => {
    const { svc, repo, member } = setup();
    repo.teamSwitch = true;
    repo.members.set('nurse', { id: 'nurse', tenantId: T, login: 'nurse', displayName: '护士（合成）', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false });
    repo.members.set('gone', { id: 'gone', tenantId: T, login: 'gone', displayName: '停用（合成）', tenantRoles: [], platformAdmin: false, status: 'disabled', ssoEnabled: false });
    const team = await svc.org.createTeamSpace(await member(), { name: '心衰随访小组', parentId: null });
    const owner = await member();
    expect(owner.teamSpaces?.has(team.id)).toBe(true);
    for (const roles of [['space_owner'], ['member', 'developer']]) {
      await expect(svc.putSpaceMember(owner, team.id, 'nurse', roles)).rejects.toMatchObject({ status: 403, publicCode: 'team-space-roles' });
    }
    await expect(svc.putSpaceMember(owner, team.id, 'gone', ['member'])).rejects.toMatchObject({ status: 400, publicCode: 'team-space-roles' });
    await expect(svc.putSpaceMember(owner, team.id, 'nurse', ['member', 'nurse'])).resolves.toMatchObject({ roles: ['member', 'nurse'] });
    // A tenant admin may still appoint (the admin is trusted with every space).
    await expect(svc.putSpaceMember(admin, team.id, 'nurse', ['member', 'space_owner'])).resolves.toBeTruthy();
    for (const action of ['plugin.author', 'preset.author', 'plugin.review'] as const) expect(can(owner, action, { spaceId: team.id }), action).toBe(false);
    expect(can(owner, 'model.list')).toBe(false);
    expect(can(owner, 'space.update', { spaceId: team.id })).toBe(true);
    expect(can(owner, 'space.members.manage', { spaceId: team.id })).toBe(true);
    // The same roles in a department space keep their powers.
    expect(can({ ...owner, teamSpaces: new Set() }, 'plugin.review', { spaceId: team.id })).toBe(true);
  });

  it('REQ-TEN-002 审计员不能自建团队空间（职责分离）', async () => {
    const { svc, repo } = setup();
    repo.teamSwitch = true;
    await expect(svc.org.createTeamSpace({ ...auditor, memberId: 'doc' }, { name: '审计员的小组', parentId: null })).rejects.toMatchObject({ status: 403 });
  });

  it('REQ-TEN-001 me 附加信息：本人组织单元与开关', async () => {
    const { svc, repo } = setup();
    const u = await svc.org.createUnit(admin, { parentId: null, kind: 'department', name: '心内科', code: null, sortOrder: 0 });
    await svc.org.setMemberProfile(admin, 'doc', { orgUnitId: u.id, title: '主治医师' });
    const doc = (await repo.getMember(T, 'doc'))!;
    expect(await svc.org.meExtras({ ...admin, memberId: 'doc', tenantRoles: [], member: doc })).toEqual({ orgUnit: { id: u.id, name: '心内科' }, teamSpacesAllowed: false });
  });
});

describe('REQ-TEN-004 团队空间的数据边界固定（规格 057 决定 4）', () => {
  const S = 'team-space';
  function consoleFor(kind: string) {
    const spaces = new Map<string, { raw: Record<string, unknown>; revision: number; kind: string }>([[S, { raw: {}, revision: 1, kind }]]);
    const svc = new ConsoleService({
      configs: { lockForUpdate: async (_t, id) => spaces.get(id), read: async (_t, id) => spaces.get(id), write: async (_t, id, config, revision) => void spaces.set(id, { raw: { ...config }, revision, kind }) },
      models: { list: async () => [], upsert: async () => { throw new Error('unused'); }, lockShared: async () => [], lockForDelete: async () => undefined, referencedBy: async () => [], remove: async () => undefined, getEgress: async () => false, setEgress: async () => false },
      auditQuery: { search: async () => [], rows: async () => [] },
      audit: { record: () => undefined },
      auditors: { countActiveAuditors: async () => 1 },
    });
    return { svc, spaces };
  }
  const owner: Principal = { tenantId: T, memberId: 'doc', platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S, ['space_owner', 'member']]]), memberships: new Set([S]) };

  it('REQ-TEN-004 团队空间不能改为"本空间"范围、开启紧急访问或临时授权申请——负责人与租户管理员都不行', async () => {
    const { svc } = consoleFor('team');
    for (const who of [owner, admin]) {
      for (const over of [{ defaultScope: 'space' as const }, { breakGlassMaxMinutes: 30 }, { grantRequestsAllowed: true }, { toolAllowlist: { member: ['synthetic-clinical_get_patient'] } }, { authoringToolAllowlist: [{ entryId: 'e', tool: 't' }] }]) {
        await expect(svc.putSpaceConfig(who, S, { revision: 1, config: cfg(over) })).rejects.toMatchObject({ status: 400, publicCode: 'team-space-config' });
      }
    }
    // Everything else stays editable by the owner (e.g. the local tools switch); empty role lists are stored as {}.
    await expect(svc.putSpaceConfig(owner, S, { revision: 1, config: cfg({ localTools: false, toolAllowlist: { member: [] } }) })).resolves.toMatchObject({ revision: 2, config: { toolAllowlist: {} } });
  });

  it('REQ-TEN-004 其他类型的空间不受此限制', async () => {
    const { svc } = consoleFor('department');
    await expect(svc.putSpaceConfig(admin, S, { revision: 1, config: cfg({ defaultScope: 'space' }) })).resolves.toMatchObject({ revision: 2 });
  });

  it('REQ-TEN-004 teamConfigProblems 列出越界的键', () => {
    expect(teamConfigProblems({ defaultScope: 'space', breakGlassMaxMinutes: 5, grantRequestsAllowed: true, toolAllowlist: { doctor: ['x'] }, authoringToolAllowlist: [{}] })).toEqual(['defaultScope', 'breakGlassMaxMinutes', 'grantRequestsAllowed', 'toolAllowlist', 'authoringToolAllowlist']);
    expect(teamConfigProblems({ toolAllowlist: { doctor: [] }, authoringToolAllowlist: [] })).toEqual([]);
    expect(teamConfigProblems({ defaultScope: 'own', breakGlassMaxMinutes: 0, grantRequestsAllowed: false })).toEqual([]);
  });
});
