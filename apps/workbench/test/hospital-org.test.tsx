// Spec 057 P0 part 1: the sidebar's spaces grouped by kind with 「新建空间」 (team spaces), the console's 组织架构 page
// (units, members' unit and title, the team-space switch) and the space placement form. Synthetic data only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Me } from '../src/api/client.ts';
import { unitPath, unitTree, type OrgUnit } from '../src/api/organization.ts';
import { OrgPage } from '../src/console/OrgPage.tsx';
import { SpacePlacementForm } from '../src/console/SpacePlacement.tsx';
import { groupSpaces, SpaceTree } from '../src/shell/SpaceTree.tsx';
import { me, mockApi, renderWith, SPACE, SPACE2 } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const INST = '66666666-6666-4666-8666-666666666666';
const TEAM = '77777777-7777-4777-8777-777777777777';
const U1 = '88888888-8888-4888-8888-888888888881';
const U2 = '88888888-8888-4888-8888-888888888882';
const space = (id: string, name: string, kind: string, parentId: string | null = null) => ({ id, name, roles: ['member'], defaultPurpose: 'clinical', defaultScope: 'own', breakGlassMaxMinutes: 0, grantExpiresAt: null, kind, parentId });
const hospitalMe = (teamSpacesAllowed: boolean) =>
  ({ ...me, teamSpacesAllowed, spaces: [space(SPACE, '心内科', 'department', INST), space(TEAM, '心衰随访小组', 'team', SPACE), space(INST, '演示医院', 'institution'), space(SPACE2, '旧空间', 'general')] }) as unknown as Me;
const tree = (m: Me, onSpace = vi.fn()) => renderWith(<SpaceTree me={m} spaceId={undefined} sessions={[]} selectedSessionId={undefined} now={0} filter={undefined} onSpace={onSpace} onSession={vi.fn()} onCloseSession={vi.fn()} />);

describe('REQ-TEN-001 工作台侧栏的空间层级（规格 057）', () => {
  it('REQ-TEN-001 按 机构 › 科室 › 团队 › 其他 分组，并显示可见的上级', () => {
    expect(groupSpaces(hospitalMe(false).spaces).map((g) => [g.kind, g.spaces.map((s) => s.name)])).toEqual([
      ['institution', ['演示医院']],
      ['department', ['心内科']],
      ['team', ['心衰随访小组']],
      ['general', ['旧空间']],
    ]);
    tree(hospitalMe(false));
    expect(screen.getByTestId('space-group-institution').textContent).toContain('机构空间');
    expect(within(screen.getByTestId('space-group-team')).getByText('· 心内科')).toBeTruthy();
    expect(screen.queryByTestId('new-team-space')).toBeNull();
  });

  it('REQ-TEN-001 没有分类的租户保持平铺（无分组标题）', () => {
    tree(me as unknown as Me);
    expect(screen.getAllByTestId('space-folder')).toHaveLength(2);
    expect(screen.queryByTestId('space-group-general')).toBeNull();
  });

  it('REQ-TEN-001 开关打开时成员可新建团队空间：上级只列本人的机构 / 科室空间，建好后切换过去', async () => {
    const api = mockApi({ 'POST /api/spaces': { status: 201, body: { id: '99999999-9999-4999-8999-999999999999', name: '小组', status: 'active', configRevision: 1, kind: 'team', parentId: SPACE, orgUnitId: null, createdBy: me.member.id } } });
    const onSpace = vi.fn();
    tree(hospitalMe(true), onSpace);
    await userEvent.click(screen.getByTestId('new-team-space'));
    await userEvent.type(await screen.findByLabelText('团队空间名称'), '小组');
    await userEvent.click(screen.getByLabelText('上级空间'));
    const options = [...document.querySelectorAll('.ant-select-item-option')].map((o) => o.textContent);
    expect(options).toEqual(['心内科（科室空间）', '演示医院（机构空间）']);
    await userEvent.click(screen.getByText('心内科（科室空间）'));
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    await waitFor(() => expect(onSpace).toHaveBeenCalledWith('99999999-9999-4999-8999-999999999999'));
    expect(api.find((c) => c.key === 'POST /api/spaces')?.body).toEqual({ name: '小组', parentId: SPACE });
  });

  it('REQ-TEN-001 服务端拒绝（开关已关）时显示中文原因', async () => {
    mockApi({ 'POST /api/spaces': { status: 403, body: { code: 'team-spaces-disabled', message: '本租户未开放成员自建团队空间', traceId: 't' } } });
    tree(hospitalMe(true));
    await userEvent.click(screen.getByTestId('new-team-space'));
    await userEvent.type(await screen.findByLabelText('团队空间名称'), '小组');
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect((await screen.findByTestId('new-team-space-error')).textContent).toContain('未开放');
  });
});

const units: OrgUnit[] = [
  { id: U1, parentId: null, kind: 'division', name: '内科', code: null, sortOrder: 0 },
  { id: U2, parentId: U1, kind: 'department', name: '心内科', code: 'XNK', sortOrder: 0 },
];
const members = [
  { id: 'm1', login: 'doctor', displayName: '演示医生', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false, orgUnitId: U2, title: '主治医师' },
  { id: 'm2', login: 'admin', displayName: '管理员', tenantRoles: ['tenant_admin'], platformAdmin: false, status: 'active', ssoEnabled: false, orgUnitId: null, title: null },
];

describe('REQ-TEN-001 控制台 › 组织架构（规格 057）', () => {
  it('REQ-TEN-001 树与路径', () => {
    expect(unitTree(units).map((n) => [n.unit.name, n.children.map((c) => c.unit.name)])).toEqual([['内科', ['心内科']]]);
    expect(unitPath(units, U2)).toBe('内科 / 心内科');
  });

  it('REQ-TEN-001 显示组织树与成员；选中单元只看该单元及下级的成员；可改职称与开关', async () => {
    const api = mockApi({
      'GET /api/admin/org-units': { body: units },
      'GET /api/admin/members': { body: members },
      'GET /api/admin/tenant/team-spaces': { body: { allowed: false } },
      'PUT /api/admin/tenant/team-spaces': (b) => ({ body: b }),
      'PUT /api/admin/members/m1/profile': (b) => ({ body: { ...members[0], ...(b as object) } }),
    });
    renderWith(<OrgPage canEdit />);
    expect(await screen.findByTestId('org-unit-心内科')).toBeTruthy();
    expect(await screen.findByText('演示医生')).toBeTruthy();
    expect(screen.getByText('管理员')).toBeTruthy();
    await userEvent.click(screen.getByText('内科'));
    await waitFor(() => expect(screen.queryByText('管理员')).toBeNull());
    const title = screen.getByLabelText('doctor 的职称');
    await userEvent.clear(title);
    await userEvent.type(title, '副主任医师{enter}');
    await waitFor(() => expect(api.find((c) => c.key === 'PUT /api/admin/members/m1/profile')?.body).toEqual({ orgUnitId: U2, title: '副主任医师' }));
    await userEvent.click(screen.getByTestId('team-spaces-switch'));
    await waitFor(() => expect(api.find((c) => c.key === 'PUT /api/admin/tenant/team-spaces')?.body).toEqual({ allowed: true }));
  });

  it('REQ-TEN-001 审计员只读：没有编辑按钮，输入框不可用', async () => {
    mockApi({ 'GET /api/admin/org-units': { body: units }, 'GET /api/admin/members': { body: members }, 'GET /api/admin/tenant/team-spaces': { body: { allowed: true } } });
    renderWith(<OrgPage canEdit={false} />);
    expect(await screen.findByTestId('org-unit-心内科')).toBeTruthy();
    expect(screen.queryByTestId('org-add-root')).toBeNull();
    expect(screen.queryByText('添加下级')).toBeNull();
    expect((await screen.findByLabelText('doctor 的职称')).hasAttribute('disabled')).toBe(true);
  });

  it('REQ-TEN-001 创建科室空间：须绑定组织单元；上级只列机构空间', async () => {
    const api = mockApi({ 'GET /api/admin/org-units': { body: units }, 'POST /api/admin/spaces': (b) => ({ status: 201, body: { id: TEAM, status: 'active', configRevision: 1, createdBy: null, ...(b as object) } }) });
    const onDone = vi.fn();
    renderWith(<SpacePlacementForm spaces={[{ id: INST, name: '演示医院', kind: 'institution' }, { id: SPACE, name: '心内科', kind: 'department' }]} onDone={onDone} />);
    await userEvent.type(screen.getByLabelText('名称'), '心血管中心');
    await userEvent.click(screen.getByRole('button', { name: /创建空间/ }));
    expect(await screen.findByText('科室空间须绑定组织单元')).toBeTruthy();
    await userEvent.click(screen.getByLabelText('上级空间'));
    expect([...document.querySelectorAll('.ant-select-item-option')].map((o) => o.textContent)).toEqual(['演示医院（机构空间）']);
    await userEvent.click(screen.getByText('演示医院（机构空间）'));
    await userEvent.click(screen.getByLabelText('组织单元'));
    await userEvent.click(await screen.findByTitle('内科'));
    await userEvent.click(screen.getByRole('button', { name: /创建空间/ }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(api.find((c) => c.key === 'POST /api/admin/spaces')?.body).toEqual({ name: '心血管中心', kind: 'department', parentId: INST, orgUnitId: U1 });
  });
});
