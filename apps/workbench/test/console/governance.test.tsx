// Spec 056 package A: the control plane overview (a failed count reads "读取失败", never 0; no request for a count the
// caller may not read), the new route whitelist, the read-only policy page, the plugin matrix, the approvals overview
// without any question text, and the runtime page (capabilities by name, profile summary). Synthetic data only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConsoleApp from '../../src/console/ConsoleApp.tsx';
import { ApprovalsPage } from '../../src/console/governance/ApprovalsPage.tsx';
import { DataPolicyPage } from '../../src/console/governance/DataPolicyPage.tsx';
import { PluginPermissionsPage } from '../../src/console/governance/PluginPermissionsPage.tsx';
import { RuntimePage } from '../../src/console/governance/RuntimePage.tsx';
import { parseConsoleHash } from '../../src/console/route.ts';
import { SPACE, me, mockApi, renderWith } from '../helpers.tsx';

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '#/');
});
const withRoles = (tenantRoles: string[], spaces = me.spaces) => ({ ...me, member: { ...me.member, tenantRoles, platformAdmin: false }, spaces });
const ownerSpaces = [{ ...me.spaces[0]!, roles: ['space_owner'] }];
const ID = '0f0e0d0c-0b0a-4908-8706-050403020100';
const POLICY = {
  version: 3, kernelMaxLevel: 'L2', executorMaxLevel: 'L3', l3FreeTextToEgressParent: false,
  purposes: [
    { purpose: 'clinical', maxLevel: 'L2', domainMaxLevel: 'L3', write: 'needs_approval', handleArgs: 'allow', breakGlass: true, reveal: 'identifiers' },
    { purpose: 'qc_audit', maxLevel: 'L2', domainMaxLevel: 'L2', write: 'needs_approval', handleArgs: 'allow', breakGlass: false, reveal: 'none' },
    { purpose: 'research', maxLevel: 'L1', domainMaxLevel: 'L1', write: 'deny', handleArgs: 'deny', breakGlass: false, reveal: 'none' },
  ],
  spaces: [{ spaceId: SPACE, spaceName: '心内科', status: 'active', defaultPurpose: 'research', maxLevel: 'L1', breakGlassMaxMinutes: 0, grantRequestsAllowed: false }],
};
const RUNTIME = {
  production: '1.0.0',
  versions: [
    { version: '0.9.0', production: false, capabilities: [{ name: 'cancel', value: true }, { name: 'profilePreparation', value: 'none' }] },
    { version: '1.0.0', production: true, capabilities: [{ name: 'cancel', value: true }, { name: 'profilePreparation', value: 'dsh-plugin-cli' }] },
  ],
  spaces: [{ spaceId: SPACE, spaceName: '心内科', status: 'active', kernelVersion: '1.0.0', pinned: false, personalInstances: 2 }],
  instances: [{ kernelVersion: '1.0.0', shared: 1, personal: 2 }],
};
const APPROVALS = {
  counts: { pending: 2, answered: 1, approved: 0, rejected: 0, expired: 0, cancelled: 0 }, overdue: 1, truncated: false,
  items: [{ id: ID, kind: 'write', status: 'pending', spaceId: SPACE, spaceName: '心内科', member: { id: me.member.id, displayName: '李医生' }, createdAt: '2026-11-28T00:00:00Z', expiresAt: '2026-11-28T01:00:00Z', decidedAt: null, overdue: true }],
};

describe('规格 056 包 A 控制台外壳与治理页', () => {
  it('REQ-CH-009 新页面加入路由白名单，缺省进入控制面总览', async () => {
    for (const page of ['overview', 'data-policy', 'plugin-permissions', 'approvals', 'runtime', 'knowledge', 'memory', 'evaluation', 'artifacts']) {
      expect(parseConsoleHash(`#/console/${page}`)).toEqual({ kind: 'page', page });
    }
    history.replaceState(null, '', '#/console');
    mockApi({ 'GET /api/break-glass?review=pending&limit=200': { body: [] } });
    renderWith(<ConsoleApp me={withRoles(['auditor'], []) as never} />);
    expect(await screen.findByTestId('overview-page')).toBeTruthy();
    expect(within(screen.getByRole('menu', { name: '管理菜单' })).getByRole('menuitem', { name: '控制面总览' }).className).toContain('selected');
  });

  it('REQ-CH-009 总览 12 张卡片：读取失败显示"读取失败"而不是 0，无权的计数不发请求', async () => {
    history.replaceState(null, '', '#/console/overview');
    const calls = mockApi({
      'GET /api/break-glass?review=pending&limit=200': { body: [] },
      'GET /api/admin/access-policy': { body: POLICY },
      'GET /api/space-grants?view=managed&status=pending': { body: [] },
      'GET /api/admin/models': { body: [{}, {}, {}] },
      'GET /api/spaces/33333333-3333-4333-8333-333333333333/preset-reviews': { body: [] },
      'GET /api/admin/approvals': { status: 503, body: { code: 'governance-unavailable', message: '治理信息暂时读取失败' } },
      'GET /api/admin/runtime': { body: RUNTIME },
      'GET /api/admin/spaces/33333333-3333-4333-8333-333333333333/kb/documents': { body: [{ status: 'active' }, { status: 'retired' }] },
      'GET /api/admin/spaces/33333333-3333-4333-8333-333333333333/eval-sets': { body: { sets: [{ id: '0f0e0d0c-0b0a-4908-8706-050403020199' }] } },
      'GET /api/admin/eval-sets/0f0e0d0c-0b0a-4908-8706-050403020199/runs': { body: { runs: [{ status: 'completed', total: 4, passed: 3, startedAt: '2026-11-28T00:00:00Z' }, { status: 'completed', total: 4, passed: 1, startedAt: '2026-11-27T00:00:00Z' }] } },
      'GET /api/admin/artifacts?status=pending': { status: 503, body: { code: 'x', message: '读取失败' } },
      'GET /api/admin/memory/summary': { body: { spaceCandidates: [{ spaceId: '33333333-3333-4333-8333-333333333333', count: 4 }], members: [] } },
    });
    renderWith(<ConsoleApp me={withRoles([], ownerSpaces) as never} />);
    expect(await screen.findByTestId('overview-page')).toBeTruthy();
    for (let n = 1; n <= 12; n++) expect(screen.getByTestId(`overview-card-${n}`)).toBeTruthy();
    const approvals = screen.getByTestId('overview-card-11');
    await waitFor(() => expect(within(approvals).getAllByText('读取失败')).toHaveLength(2));
    expect(within(approvals).queryByText('0')).toBeNull();
    const runtime = screen.getByTestId('overview-card-12');
    await waitFor(() => expect(within(runtime).getAllByText('2')).toHaveLength(2));
    await waitFor(() => expect(within(screen.getByTestId('overview-card-5')).getByText('3')).toBeTruthy());
    expect(within(screen.getByTestId('overview-card-1')).getByText('1')).toBeTruthy();
    await waitFor(() => expect(within(screen.getByTestId('overview-card-6')).getByText('1')).toBeTruthy());
    await waitFor(() => expect(within(screen.getByTestId('overview-card-8')).getByText('75%')).toBeTruthy());
    await waitFor(() => expect(within(screen.getByTestId('overview-card-9')).getByText('读取失败')).toBeTruthy());
    await waitFor(() => expect(within(screen.getByTestId('overview-card-10')).getByText('4')).toBeTruthy());
    // A space owner may not read members, data plugins or the review queue: "—" and no request.
    expect(within(screen.getByTestId('overview-card-3')).getByText('—')).toBeTruthy();
    expect(calls.some((c) => c.key.startsWith('GET /api/admin/members') || c.key.startsWith('GET /api/admin/data-plugins') || c.key.includes('/api/admin/market/versions'))).toBe(false);
    // Clicking a card opens its page.
    expect(within(screen.getByTestId('overview-card-2')).getByRole('link', { name: '进入' }).getAttribute('href')).toBe('#/console/data-policy');
    await userEvent.click(screen.getByTestId('overview-card-2'));
    expect(await screen.findByTestId('data-policy-page')).toBeTruthy();
  });

  it('REQ-TEN-006 数据权限策略只读显示三种用途的级别与空间用途', async () => {
    mockApi({ 'GET /api/admin/access-policy': { body: POLICY } });
    renderWith(<DataPolicyPage showGrants={false} />);
    const purposes = await screen.findByTestId('policy-purposes');
    expect(within(purposes).getByText('科研')).toBeTruthy();
    expect(within(purposes).getAllByText('L2')).toHaveLength(3);
    expect(within(screen.getByTestId('policy-spaces')).getByText('心内科')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /保存|编辑/ })).toBeNull();
    expect(screen.queryByRole('tab', { name: '访问授权' })).toBeNull();
  });

  it('REQ-PLG-003 插件权限矩阵按空间列出且提供既有写入口的链接', async () => {
    mockApi({
      'GET /api/admin/plugin-permissions?spaceId=33333333-3333-4333-8333-333333333333': {
        body: {
          spaceId: SPACE, spaceName: '心内科', localTools: false, allowMemberPluginInstalls: true, sources: { market: 'ok', data: 'ok', connector: 'unavailable' },
          rows: [
            { kind: 'data', id: ID, name: 'lab-data', title: '检验数据（合成）', version: '2.0.0', scope: 'tenant', state: 'ready', effective: true, disabled: false, disableId: null, ceilingRoles: ['doctor', 'nurse'], roles: ['doctor'], effectiveRoles: ['doctor'], tools: [{ server: 'lab', tool: 'query_results', level: 'L2', purposes: ['clinical'], toolRoles: null, effectiveRoles: ['doctor'] }] },
            { kind: 'market', id: '0f0e0d0c-0b0a-4908-8706-050403020101', name: 'pkg-off', title: null, version: '1.0.0', scope: 'space', state: 'active', effective: false, disabled: true, disableId: ID, ceilingRoles: null, roles: null, effectiveRoles: null, tools: [] },
          ],
          roleNames: ['doctor', 'member', 'nurse'],
        },
      },
    });
    renderWith(<PluginPermissionsPage isAdmin={false} ownedSpaces={[{ id: SPACE, name: '心内科' }]} />);
    const matrix = await screen.findByTestId('plugin-matrix');
    expect(within(matrix).getByText('检验数据（合成）')).toBeTruthy();
    expect(within(matrix).getByText('doctor、nurse')).toBeTruthy();
    expect(within(matrix).getByText('已禁用')).toBeTruthy();
    expect(within(matrix).getByRole('link', { name: '收窄角色' }).getAttribute('href')).toBe('#/console/space-data-plugins');
    expect(within(matrix).getByRole('link', { name: '禁用 / 更新' }).getAttribute('href')).toBe('#/console/installs');
    expect(screen.getByTestId('local-tools').textContent).toContain('关闭');
    expect(screen.getByText('连接器插件：本部署未启用')).toBeTruthy();
  });

  it('REQ-DP-003 租户管理员逐工具设置角色（规格 056 P1）：保存后重新读取；空间负责人没有设置入口', async () => {
    let rule: string[] | null = null;
    const matrix = () => ({
      body: {
        spaceId: SPACE, spaceName: '心内科', localTools: false, allowMemberPluginInstalls: false, sources: { market: 'ok', data: 'ok', connector: 'ok' },
        rows: [{ kind: 'data', id: ID, name: 'lab-data', title: '检验数据（合成）', version: '2.0.0', scope: 'tenant', state: 'ready', effective: true, disabled: false, disableId: null, ceilingRoles: null, roles: null, effectiveRoles: null,
          tools: [{ server: 'lab', tool: 'query_results', level: 'L2', purposes: ['clinical'], toolRoles: rule, effectiveRoles: rule }] }],
        roleNames: ['doctor', 'member', 'nurse'],
      },
    });
    const calls = mockApi({
      'GET /api/admin/spaces': { body: [{ id: SPACE, name: '心内科', status: 'active' }] },
      'GET /api/admin/plugin-permissions?spaceId=33333333-3333-4333-8333-333333333333': () => matrix(),
      [`PUT /api/admin/data-plugins/${ID}/tools/lab/query_results/roles`]: (body: unknown) => {
        rule = (body as { roles: string[] | null }).roles;
        return { body: { installId: ID, server: 'lab', tool: 'query_results', roles: rule } };
      },
    });
    const user = userEvent.setup();
    renderWith(<PluginPermissionsPage isAdmin ownedSpaces={[]} />);
    expect((await screen.findByTestId('tool-effective-roles')).textContent).toContain('工具不另限');
    await user.click(screen.getByTestId('edit-tool-roles'));
    await user.click(await screen.findByText('只允许所选角色（不选即全部拒绝）'));
    await user.click(screen.getByLabelText('nurse'));
    await user.click(screen.getByRole('button', { name: /保\s*存/ }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('PUT '))).toBe(true));
    expect(calls.find((c) => c.key.startsWith('PUT '))!.body).toEqual({ roles: ['nurse'] });
    await waitFor(() => expect(screen.getByTestId('tool-effective-roles').textContent).toContain('工具限：nurse'));
  });

  it('REQ-DP-003 空间负责人看到工具角色但没有设置入口', async () => {
    mockApi({
      'GET /api/admin/plugin-permissions?spaceId=33333333-3333-4333-8333-333333333333': {
        body: {
          spaceId: SPACE, spaceName: '心内科', localTools: false, allowMemberPluginInstalls: false, sources: { market: 'ok', data: 'ok', connector: 'ok' },
          rows: [{ kind: 'data', id: ID, name: 'lab-data', title: '检验数据（合成）', version: '2.0.0', scope: 'tenant', state: 'ready', effective: true, disabled: false, disableId: null, ceilingRoles: null, roles: null, effectiveRoles: null,
            tools: [{ server: 'lab', tool: 'query_results', level: 'L2', purposes: ['clinical'], toolRoles: [], effectiveRoles: [] }] }],
          roleNames: ['doctor'],
        },
      },
    });
    renderWith(<PluginPermissionsPage isAdmin={false} ownedSpaces={[{ id: SPACE, name: '心内科' }]} />);
    expect((await screen.findByTestId('tool-effective-roles')).textContent).toContain('工具限：全部拒绝');
    expect(screen.queryByTestId('edit-tool-roles')).toBeNull();
  });

  it('REQ-APR-001 审批总览只显示元数据与计数', async () => {
    mockApi({ 'GET /api/admin/approvals': { body: APPROVALS } });
    renderWith(<ApprovalsPage isAdmin={false} ownedSpaces={[{ id: SPACE, name: '心内科' }]} canSeeBreakGlass={false} canReviewBreakGlass={false} />);
    const table = await screen.findByTestId('approvals-table');
    expect(within(table).getByText(ID.slice(0, 8))).toBeTruthy();
    expect(within(table).getByText('写回审批')).toBeTruthy();
    expect(within(table).getByText('逾期')).toBeTruthy();
    expect(within(screen.getByTestId('approval-counts')).getByText('待处理')).toBeTruthy();
    // No column for titles, questions or answers.
    for (const h of ['标题', '问题', '答复']) expect(within(table).queryByRole('columnheader', { name: h })).toBeNull();
    expect(screen.queryByRole('tab', { name: '紧急访问' })).toBeNull();
    expect(screen.getByRole('tab', { name: '访问授权' })).toBeTruthy();
  });

  it('REQ-KER-008 运行时与版本：能力按名称列出，下发配置显示摘要', async () => {
    mockApi({
      'GET /api/admin/runtime': { body: RUNTIME },
      'GET /api/admin/spaces/33333333-3333-4333-8333-333333333333/kernel-profile': {
        body: { spaceId: SPACE, spaceName: '心内科', kernelVersion: '1.0.0', capabilities: ['cancel', 'profilePreparation'], baseRows: ['tool-bash'], plugins: ['pkg-on'], models: ['local-qwen'], defaultModel: 'local-qwen', localTools: true, instructions: [{ layer: 'tenant', present: true, chars: 9 }, { layer: 'space', present: false, chars: 0 }] },
      },
    });
    renderWith(<RuntimePage isAdmin={false} ownedSpaces={[{ id: SPACE, name: '心内科' }]} />);
    const caps = await screen.findByTestId('capability-table');
    expect(within(caps).getByText('取消回合')).toBeTruthy();
    expect(within(caps).getByText('dsh-plugin-cli')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: '实例' })).toBeNull();
    // A space owner sees the version, cannot switch it.
    expect(within(screen.getByTestId('runtime-spaces')).queryByRole('combobox')).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: '下发配置（patch）' }));
    const profile = await screen.findByTestId('kernel-profile');
    await waitFor(() => expect(within(profile).getByText('有内容（9 字）', { exact: false })).toBeTruthy());
    expect(within(profile).getByText('local-qwen（缺省）')).toBeTruthy();
  });

  it('REQ-KER-008 运行时与版本：固定了版本的空间可以改回跟随生产版本', async () => {
    const calls = mockApi({
      'GET /api/admin/runtime': { body: { ...RUNTIME, spaces: [{ ...RUNTIME.spaces[0], kernelVersion: '0.9.0', pinned: true }] } },
      [`PUT /api/admin/spaces/${SPACE}/kernel`]: { body: { id: SPACE, name: '心内科', status: 'active', configRevision: 3 } },
      'GET /api/admin/spaces/33333333-3333-4333-8333-333333333333/kernel-profile': { status: 404, body: { error: { code: 'not_found', message: 'x' } } },
    });
    renderWith(<RuntimePage isAdmin ownedSpaces={[]} />);
    const combo = await within(await screen.findByTestId('runtime-spaces')).findByRole('combobox', { name: '心内科 内核版本' });
    await userEvent.click(combo);
    await userEvent.click(await screen.findByTitle('跟随生产版本（1.0.0）'));
    await waitFor(() => expect(calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/kernel`)?.body).toEqual({ kernelVersion: null }));
  });
});

