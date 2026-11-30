// Spec 057 P0 (migrations 0069–0071, PgTenancyRepo): org units under tenant RLS, the acyclic tree, members' unit binding
// within the tenant, space kinds and hierarchy rules, the team-space switch only through its definer function, the team
// space's fixed configuration, and no data plugin mounts for team-space sessions. Runs on a scratch database (the
// isolation suite; never on the shared test server's database). Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgTenancyRepo } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const repo = new PgTenancyRepo(app);
let A: Seed;
let B: Seed;

const mountRows = async (sessionId: string) => (await owner.withOwner((tx) => tx.query('select 1 from session_data_mounts where session_id = $1', [sessionId]))).rows.length;
const asTenant = <T>(s: Seed, fn: Parameters<Database['withTenant']>[1]) => app.withTenant(s.tenantId, fn) as Promise<T>;

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'org-a');
  B = await seedTenant(owner, 'org-b');
});
afterAll(async () => {
  await Promise.all([owner.close(), app.close()]);
});

describe('REQ-TEN-001 组织单元（迁移 0069）', () => {
  it('REQ-TEN-001 他租户的组织单元读不到、写不进；成员只能挂到本租户的单元', async () => {
    const neike = await repo.createOrgUnit(A.tenantId, { parentId: null, kind: 'division', name: '内科（合成）', code: null, sortOrder: 0 });
    expect((await repo.listOrgUnits(B.tenantId)).map((u) => u.id)).not.toContain(neike.id);
    expect(await repo.getOrgUnit(B.tenantId, neike.id)).toBeUndefined();
    await expect(asTenant(B, (tx) => tx.query("insert into org_units (tenant_id, kind, name) values ($1, 'division', '越权（合成）')", [A.tenantId]))).rejects.toThrow(/row-level security/);
    // B's member pointed at A's unit: the composite foreign key refuses it (RLS also hides the unit).
    await expect(asTenant(B, (tx) => tx.query('update members set org_unit_id = $1 where id = $2', [neike.id, B.memberId]))).rejects.toThrow(/foreign key/);
    const m = await repo.setMemberProfile(A.tenantId, A.memberId, { orgUnitId: neike.id, title: '主治医师' });
    expect(m).toMatchObject({ orgUnitId: neike.id, title: '主治医师' });
    expect(await repo.deleteOrgUnit(A.tenantId, neike.id)).toBe('in-use');
    await repo.setMemberProfile(A.tenantId, A.memberId, { orgUnitId: null, title: null });
    expect(await repo.deleteOrgUnit(B.tenantId, neike.id)).toBe('not-found');
    expect(await repo.deleteOrgUnit(A.tenantId, neike.id)).toBe('deleted');
  });

  it('REQ-TEN-001 数据库拒绝成环与超过 6 级', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push((await repo.createOrgUnit(A.tenantId, { parentId: ids.at(-1) ?? null, kind: 'department', name: `层级${i}-${randomUUID().slice(0, 4)}`, code: null, sortOrder: 0 })).id);
    await expect(repo.createOrgUnit(A.tenantId, { parentId: ids[5]!, kind: 'ward', name: '第七级（合成）', code: null, sortOrder: 0 })).rejects.toThrow(/depth/);
    await expect(repo.updateOrgUnit(A.tenantId, ids[0]!, { parentId: ids[3]!, kind: 'department', name: '层级0-环', code: null, sortOrder: 0 })).rejects.toThrow(/cycle/);
  });

  it('REQ-TEN-002 应用角色只有组织单元的列级 update，成员只新增 org_unit_id 与 title 的写权限', async () => {
    await expect(asTenant(A, (tx) => tx.query('update org_units set tenant_id = tenant_id'))).rejects.toThrow(/permission denied/);
    await expect(asTenant(A, (tx) => tx.query('update members set platform_admin = true where id = $1', [A.memberId]))).rejects.toThrow(/permission denied/);
  });
});

describe('REQ-TEN-001 空间类型与层级（迁移 0070）', () => {
  it('REQ-TEN-001 科室空间须绑定单元且一单元一科室；上级类型受限；团队不能与其他类型互转', async () => {
    const u = await repo.createOrgUnit(A.tenantId, { parentId: null, kind: 'department', name: `心内科-${randomUUID().slice(0, 4)}`, code: null, sortOrder: 0 });
    const inst = await repo.createSpace(A.tenantId, `机构-${randomUUID().slice(0, 4)}`, { kind: 'institution', parentId: null, orgUnitId: null, createdBy: null });
    const dept = await repo.createSpace(A.tenantId, `科室-${randomUUID().slice(0, 4)}`, { kind: 'department', parentId: inst.id, orgUnitId: u.id, createdBy: null });
    expect(dept).toMatchObject({ kind: 'department', parentId: inst.id, orgUnitId: u.id });
    await expect(repo.createSpace(A.tenantId, `科室重复-${randomUUID().slice(0, 4)}`, { kind: 'department', parentId: null, orgUnitId: u.id, createdBy: null })).rejects.toThrow(/duplicate key/);
    await expect(repo.createSpace(A.tenantId, `无单元-${randomUUID().slice(0, 4)}`, { kind: 'department', parentId: null, orgUnitId: null, createdBy: null })).rejects.toThrow(/spaces_kind_binding/);
    const team = await repo.createSpace(A.tenantId, `团队-${randomUUID().slice(0, 4)}`, { kind: 'team', parentId: dept.id, orgUnitId: null, createdBy: A.memberId });
    await expect(repo.createSpace(A.tenantId, `团队下团队-${randomUUID().slice(0, 4)}`, { kind: 'team', parentId: team.id, orgUnitId: null, createdBy: A.memberId })).rejects.toThrow(/invalid parent space/);
    await expect(repo.createSpace(A.tenantId, `科室挂科室-${randomUUID().slice(0, 4)}`, { kind: 'department', parentId: dept.id, orgUnitId: (await repo.createOrgUnit(A.tenantId, { parentId: null, kind: 'department', name: `x-${randomUUID().slice(0, 4)}`, code: null, sortOrder: 0 })).id, createdBy: null })).rejects.toThrow(/invalid parent space/);
    await expect(asTenant(A, (tx) => tx.query("update spaces set kind = 'institution', org_unit_id = null where id = $1", [team.id]))).rejects.toThrow(/kind is fixed/);
    await expect(asTenant(A, (tx) => tx.query("update spaces set kind = 'team' where id = $1", [A.spaceId]))).rejects.toThrow(/kind is fixed/);
    await expect(asTenant(A, (tx) => tx.query('update spaces set created_by = $2 where id = $1', [team.id, A.auditorId]))).rejects.toThrow(/creator is fixed/);
    // A department with a team under it cannot become general.
    await expect(asTenant(A, (tx) => tx.query("update spaces set kind = 'general', parent_space_id = null, org_unit_id = null where id = $1", [dept.id]))).rejects.toThrow(/children/);
    // Another tenant's space can never be a parent (composite foreign key).
    await expect(repo.createSpace(B.tenantId, `跨租户-${randomUUID().slice(0, 4)}`, { kind: 'team', parentId: inst.id, orgUnitId: null, createdBy: B.memberId })).rejects.toThrow(/foreign key|invalid parent/);
    expect(await repo.countTeamSpacesCreatedBy(A.tenantId, A.memberId)).toBeGreaterThanOrEqual(1);
    expect(await repo.countTeamSpacesCreatedBy(B.tenantId, A.memberId)).toBe(0);
  });

  it('REQ-TEN-002 成员在团队空间中的访问信息标出团队空间（权限据此收回负责人的创作与审核）', async () => {
    const team = await repo.createSpace(A.tenantId, `团队访问-${randomUUID().slice(0, 4)}`, { kind: 'team', parentId: null, orgUnitId: null, createdBy: A.memberId });
    await repo.putSpaceMember(A.tenantId, team.id, A.memberId, ['space_owner', 'member']);
    const access = await repo.spaceAccessOf(A.tenantId, A.memberId);
    expect(access.teamSpaces?.has(team.id)).toBe(true);
    expect(access.teamSpaces?.has(A.spaceId)).toBe(false);
    // The creation lock reads the switch of the caller's own tenant.
    expect(await app.withTenant(A.tenantId, () => repo.beginTeamSpaceCreation(A.tenantId, A.memberId))).toBe(false);
  });

  it('REQ-TEN-001 成员自建团队空间的开关：缺省关，应用角色不能直接写，只能经函数改本租户', async () => {
    expect(await repo.teamSpacesAllowed(A.tenantId)).toBe(false);
    await expect(asTenant(A, (tx) => tx.query('update tenants set team_spaces_allowed = true where id = $1', [A.tenantId]))).rejects.toThrow(/permission denied/);
    await expect(app.withPlatform((tx) => tx.query('select set_tenant_team_spaces(true)'))).rejects.toThrow(/tenant context/);
    expect(await repo.setTeamSpacesAllowed(A.tenantId, true)).toBe(false);
    expect(await repo.teamSpacesAllowed(A.tenantId)).toBe(true);
    expect(await repo.teamSpacesAllowed(B.tenantId)).toBe(false);
    expect(await repo.setTeamSpacesAllowed(A.tenantId, false)).toBe(true);
  });
});

describe('REQ-TEN-004 团队空间的数据边界（迁移 0071）', () => {
  it('REQ-TEN-004 团队空间的配置不能改为"本空间"范围、开启紧急访问或临时授权申请', async () => {
    const team = await repo.createSpace(A.tenantId, `团队配置-${randomUUID().slice(0, 4)}`, { kind: 'team', parentId: null, orgUnitId: null, createdBy: A.memberId });
    for (const bad of [{ defaultScope: 'space' }, { breakGlassMaxMinutes: 30 }, { grantRequestsAllowed: true }, { toolAllowlist: { member: ['synthetic-clinical_get_patient'] } }, { authoringToolAllowlist: [{ entryId: 'e', tool: 't' }] }]) {
      await expect(asTenant(A, (tx) => tx.query('update spaces set config = config || $2::jsonb where id = $1', [team.id, JSON.stringify(bad)]))).rejects.toThrow(/spaces_team_config/);
    }
    await asTenant(A, (tx) => tx.query('update spaces set config = config || $2::jsonb where id = $1', [team.id, JSON.stringify({ defaultScope: 'own', breakGlassMaxMinutes: 0, grantRequestsAllowed: false, localTools: false })]));
    // Other kinds are unaffected.
    await asTenant(A, (tx) => tx.query('update spaces set config = config || $2::jsonb where id = $1', [A.spaceId, JSON.stringify({ defaultScope: 'space' })]));
  });

  it('REQ-TEN-004 团队空间的会话不写入数据插件挂载（租户范围安装也一样），其他空间照常写入', async () => {
    const team = await repo.createSpace(A.tenantId, `团队挂载-${randomUUID().slice(0, 4)}`, { kind: 'team', parentId: null, orgUnitId: null, createdBy: A.memberId });
    const session = async (spaceId: string) => {
      const id = randomUUID();
      await owner.withOwner((tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [id, A.tenantId, spaceId, A.memberId, A.instanceId]));
      return id;
    };
    const mount = (sessionId: string) =>
      asTenant(A, (tx) =>
        tx.query("insert into session_data_mounts (tenant_id, session_id, mount_id, install_id, version_source, version_id, archive_sha256, server, kernel_version) values ($1, $2, 'abcdefghijklmnop', $3, 'tenant', $4, $5, 'synth', '0.2.2-rc.1')", [
          A.tenantId,
          sessionId,
          randomUUID(),
          randomUUID(),
          Buffer.alloc(32, 7),
        ]),
      );
    const inTeam = await session(team.id);
    const inGeneral = await session(A.spaceId);
    await mount(inTeam);
    await mount(inGeneral);
    expect(await mountRows(inTeam)).toBe(0);
    expect(await mountRows(inGeneral)).toBe(1);
  });
});
