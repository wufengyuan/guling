import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConsoleApp from '../../src/console/ConsoleApp.tsx';
import { AuditPage } from '../../src/console/AuditPage.tsx';
import { InstancesPage } from '../../src/console/InstancesPage.tsx';
import { MembersPage } from '../../src/console/MembersPage.tsx';
import { ModelsPage } from '../../src/console/ModelsPage.tsx';
import { SpaceConfigForm, SpacesPage } from '../../src/console/SpacesPage.tsx';
import { createQueryClient } from '../../src/App.tsx';
import { useQuery, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { admin } from '../../src/api/admin.ts';
import { SPACE, SPACE2, me, mockApi, renderWith } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const withRoles = (tenantRoles: string[], spaces: { id: string; name: string; roles: string[] }[] = me.spaces, platformAdmin = false) => ({ ...me, member: { ...me.member, tenantRoles, platformAdmin }, spaces });
const config = { presets: [], modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical' };
const menuLabels = () => within(screen.getByRole('menu', { name: '管理菜单' })).getAllByRole('menuitem').map((i) => i.textContent);

describe('REQ-CH-002 AC1 控制台入口与菜单', () => {
  it('shows menus by role: tenant admin, space owner, auditor', () => {
    mockApi({ 'GET /api/admin/members': { body: [] }, 'GET /api/admin/spaces': { body: [] }, 'GET /api/admin/kernels': { body: { production: 'v', versions: ['v'] } }, 'GET /api/admin/audit?limit=50': { body: [] }, 'GET /api/break-glass?review=pending&limit=200': { body: [] } });
    const { unmount } = renderWith(<ConsoleApp me={withRoles(['tenant_admin']) as never} />);
    // Spec 056: grouped by the control plane's modules.
    expect(menuLabels()).toEqual(['控制面总览', '组织架构', '成员', '空间', '权限说明', '数据权限策略', '访问授权', '插件权限', '市场审核', '已安装插件', '平台市场开放', '连接器插件', '数据插件', '数据源', '模型目录', '知识库', '记忆管理', 'Agent 审核', '评测与反馈', '产物中心', '审批与人工确认', '运行时与版本', '个人实例与名额', '租户设置']);
    unmount();
    const owner = renderWith(<ConsoleApp me={withRoles([], [{ id: SPACE, name: '心内科', roles: ['space_owner'] }]) as never} />);
    expect(menuLabels()).toEqual(['控制面总览', '我负责的空间', '权限说明', '数据权限策略', '访问授权', '插件权限', '空间数据插件', '已安装插件', '连接器插件', '模型目录', '知识库', '记忆管理', 'Agent 审核', '评测与反馈', '产物中心', '审批与人工确认', '紧急访问', '运行时与版本']);
    owner.unmount();
    renderWith(<ConsoleApp me={withRoles(['auditor'], []) as never} />);
    expect(menuLabels()).toEqual(['控制面总览', '组织架构', '权限说明', '数据权限策略', '紧急访问', '审计']);
  });

  it('members without any management right see no console', () => {
    renderWith(<ConsoleApp me={withRoles([], [{ id: SPACE, name: '心内科', roles: ['member'] }]) as never} />);
    expect(screen.getByText('您没有管理权限')).toBeTruthy();
  });
});

const platformOnly = () => withRoles([], [], true) as never;

describe('REQ-CH-009 只有平台身份的成员（规格 048）', () => {
  const platformRoutes = {
    'GET /api/admin/tenants': { body: [] },
    'GET /api/platform/market/tenant-reviews': { body: [] },
    'GET /api/platform/market/package-requests': { body: [] },
    'GET /api/platform/market/package-decisions': { body: [] },
    'GET /api/platform/market/revocation-requests': { body: [] },
  };

  it('REQ-CH-009 只有平台身份的成员只看到权限说明、审计与平台区，缺省落在租户页', async () => {
    history.replaceState(null, '', '#/console');
    const calls = mockApi(platformRoutes);
    renderWith(<ConsoleApp me={platformOnly()} />);
    expect(menuLabels()).toEqual(['权限说明', '审计', '租户', '平台市场审核', '兜底审核', '包决定', '撤回请求', '数据源允许清单', '数据插件运行器']);
    await waitFor(() => expect(calls.some((c) => c.key === 'GET /api/admin/tenants')).toBe(true));
    expect(within(screen.getByRole('menu', { name: '管理菜单' })).getByRole('menuitem', { name: '租户' }).className).toContain('selected');
    expect(calls.filter((c) => c.key.startsWith('GET /api/admin/') && c.key !== 'GET /api/admin/tenants')).toEqual([]);
  });

  it.each(['members', 'spaces', 'grants', 'plugins', 'models', 'presets', 'tenant', 'instances'])('REQ-CH-009 只有平台身份的成员直接访问租户治理页得到 403 页且不请求接口：%s', async (page) => {
    history.replaceState(null, '', `#/console/${page}`);
    const calls = mockApi(platformRoutes);
    renderWith(<ConsoleApp me={platformOnly()} />);
    expect(await screen.findByText('您没有该页面的权限')).toBeTruthy();
    // Only the platform area's badge queries run; no tenant governance data is requested.
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.map((c) => c.key).filter((k) => !k.startsWith('GET /api/platform/'))).toEqual([]);
  });
});

describe('REQ-CH-002 AC2 成员', () => {
  it('creates a member with a browser-generated initial password shown once; server errors are shown', async () => {
    const calls = mockApi({
      'GET /api/admin/members': { body: [{ id: 'm1', login: 'zhang', displayName: '张医生', status: 'active', tenantRoles: [], platformAdmin: false }] },
      'POST /api/admin/members': (body) => ({ status: 201, body: { id: 'm2', login: (body as { login: string }).login, displayName: 'x', status: 'active', tenantRoles: [], platformAdmin: false } }),
      'PUT /api/admin/members/m1/status': { status: 400, body: { code: 'invalid', message: '不能移除最后一个租户管理员' } },
    });
    renderWith(<MembersPage selfId={me.member.id} />);
    expect(await screen.findByText('张医生')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '添加成员' }));
    await userEvent.type(screen.getByLabelText('登录名'), 'li');
    await userEvent.type(screen.getByLabelText('姓名'), '李医生');
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    const shown = (await screen.findByTestId('initial-password')).textContent!;
    const sent = calls.find((c) => c.key === 'POST /api/admin/members')!.body as { password: string };
    expect(shown).toContain(sent.password);
    expect(sent.password).toMatch(/^[A-Za-z2-9]{16}$/);
    await userEvent.click(screen.getByRole('button', { name: '我已记下' }));
    await waitFor(() => expect(screen.queryByText(sent.password)).toBeNull(), { timeout: 3000 });
    await userEvent.click(screen.getByRole('button', { name: '停用' }));
    expect(await screen.findByText('不能移除最后一个租户管理员')).toBeTruthy();
  });
});

describe('REQ-TEN-004 AC4 空间配置', () => {
  it('saves with the current revision and asks for a refresh on 409', async () => {
    const calls = mockApi({
      [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 7, kernelVersion: '0.2.2-rc.2', config } },
      'GET /api/admin/models': { body: [] },
      [`PUT /api/admin/spaces/${SPACE}/config`]: { status: 409, body: { code: 'conflict', message: '配置已被他人修改，请刷新后重试' } },
    });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite />);
    expect(await screen.findByText(/配置版本 7；内核版本 0.2.2-rc.2/)).toBeTruthy();
    // Spec 036 AC9: the deprecated preset list is no longer an input and never sent.
    expect(screen.queryByLabelText(/可用 preset/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '保存配置' }));
    const put = calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/config`)!.body as { revision: number; config: Record<string, unknown> };
    expect(put.revision).toBe(7);
    expect(put.config).not.toHaveProperty('presets');
    expect(put.config).not.toHaveProperty('kernelVersion');
    expect(await screen.findByText('配置已被他人修改，请刷新后重试')).toBeTruthy();
  });
});

describe('REQ-MOD-002 AC5 模型目录', () => {
  it('lists models; a referenced model cannot be deleted (server message shown)', async () => {
    mockApi({
      'GET /api/admin/models': { body: [{ name: 'ds-chat', backend: 'deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: `openbao:kv/guling/${me.tenantId}/models/deepseek`, updatedAt: '2026-11-13T00:00:00Z' }] },
      'DELETE /api/admin/models/ds-chat': { status: 409, body: { code: 'conflict', message: '该模型正被空间的模型路由引用，请先修改这些空间的配置' } },
    });
    renderWith(<ModelsPage canManage tenantId={me.tenantId} />);
    expect(await screen.findByText('ds-chat')).toBeTruthy();
    expect(screen.getAllByText('出域').length).toBeGreaterThan(1); // column header and the row's tag
    await userEvent.click(screen.getByRole('button', { name: /删\s*除/ }));
    await userEvent.click(await screen.findByRole('button', { name: /确\s*定|OK/ }));
    expect(await screen.findByText('该模型正被空间的模型路由引用，请先修改这些空间的配置')).toBeTruthy();
  });

  it('REQ-EGR-004 the tenant egress switch shows the current value and saves a change (spec 013 AC5)', async () => {
    let allowed = false;
    const calls = mockApi({
      'GET /api/admin/models': { body: [] },
      'GET /api/admin/tenant/egress': () => ({ body: { allowed } }),
      'PUT /api/admin/tenant/egress': (b) => ((allowed = (b as { allowed: boolean }).allowed), { body: { allowed } }),
    });
    renderWith(<ModelsPage canManage tenantId={me.tenantId} />);
    const sw = await screen.findByTestId('egress-switch');
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
    await userEvent.click(sw);
    await waitFor(() => expect(calls.some((c) => c.key === 'PUT /api/admin/tenant/egress' && (c.body as { allowed: boolean }).allowed)).toBe(true));
    await waitFor(() => expect(screen.getByTestId('egress-switch').getAttribute('aria-checked')).toBe('true'));
  });

  it('REQ-EGR-004 saving a routed model that may now leave the domain asks first, listing the spaces (spec 013 AC6)', async () => {
    const entry = { name: 'compat', backend: 'ollama', backendModel: 'q', egress: false, keyRef: null, updatedAt: '2026-11-14T00:00:00Z' };
    const calls = mockApi({
      'GET /api/admin/models': { body: [entry] },
      'GET /api/admin/tenant/egress': { body: { allowed: false } },
      'GET /api/admin/model-backends': { body: [{ name: 'ollama', egress: false }, { name: 'openai-compatible', egress: true }] },
      'PUT /api/admin/models/compat': (b) =>
        (b as { confirmEgress?: boolean }).confirmEgress
          ? { body: { ...entry, backend: 'openai-compatible' } }
          : { status: 409, body: { code: 'egress-confirmation-required', message: '该模型改为可能出域后，以下空间的数据可能发往域外；确认后才会保存', details: ['心内科（33333333-3333-4333-8333-333333333333）'], traceId: 't' } },
    });
    renderWith(<ModelsPage canManage tenantId={me.tenantId} />);
    await userEvent.click(await screen.findByRole('button', { name: /修\s*改/ }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByText('ollama'));
    await userEvent.click(await screen.findByTitle('openai-compatible（出域）'));
    await userEvent.click(within(dialog).getByRole('button', { name: /保\s*存/ }));
    expect(await screen.findByText(/心内科/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(calls.filter((c) => c.key === 'PUT /api/admin/models/compat').map((c) => (c.body as { confirmEgress?: boolean }).confirmEgress)).toEqual([undefined, true]));
    Modal.destroyAll(); // static confirm dialogs live outside the rendered tree
  });

  it('REQ-EGR-004 the switch is read-only for space owners', async () => {
    mockApi({ 'GET /api/admin/models': { body: [] }, 'GET /api/admin/tenant/egress': { body: { allowed: true } } });
    renderWith(<ModelsPage canManage={false} tenantId={me.tenantId} />);
    const sw = await screen.findByTestId('egress-switch');
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    expect(sw.hasAttribute('disabled') || sw.className.includes('disabled')).toBe(true);
  });
});

describe('REQ-CH-002 AC6 内核实例', () => {
  it('restarts (drains) a ready instance', async () => {
    const calls = mockApi({ 'GET /api/admin/instances': { body: { instances: [{ id: 'g1-abc', kernelVersion: '0.2.2-rc.1', dialect: 'dsh-0.2.2', status: 'ready', activeSessions: 2 }], personalQuota: { running: 0, tenantMax: 8, memberMax: 3, refused: {} } } }, 'POST /api/admin/instances/g1-abc/restart': { status: 204 } });
    renderWith(<InstancesPage />);
    expect(await screen.findByText('就绪')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /重\s*启/ }));
    await userEvent.click(await screen.findByRole('button', { name: /确\s*定|OK/ }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/admin/instances/g1-abc/restart')).toBe(true));
  });
});

describe('REQ-AUD-002 AC7 审计', () => {
  it('filters by type and session, pages by cursor, and shows the chain verification on demand', async () => {
    const entries = [
      { seq: 9, at: '2026-11-13T00:00:09Z', type: 'approval.decided', actor: 'system', target: 'a1', payload: '{"after":{"sessionId":"s1"}}' },
      { seq: 8, at: '2026-11-13T00:00:08Z', type: 'approval.requested', actor: 'system', target: 'a1', payload: '{}' },
    ];
    const calls = mockApi({
      'GET /api/admin/members': { body: [] },
      'GET /api/admin/audit?limit=50': { body: entries },
      'GET /api/admin/audit?limit=50&type=approval.&sessionId=s1': { body: entries },
      'POST /api/admin/audit/verify': { body: { ok: false, seq: 3, reason: 'hash-mismatch' } },
    });
    renderWith(<AuditPage />);
    expect(await screen.findByText('approval.decided')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('类型前缀'), 'approval.');
    await userEvent.type(screen.getByLabelText('会话'), 's1');
    await userEvent.click(screen.getByRole('button', { name: /查\s*询/ }));
    await waitFor(() => expect(calls.some((c) => c.key === 'GET /api/admin/audit?limit=50&type=approval.&sessionId=s1')).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: '校验审计链' }));
    expect((await screen.findByTestId('verify-result')).textContent).toContain('第 3 条起不一致（哈希不符）');
  });
});

function Probe() {
  useQuery({ queryKey: ['admin', 'models'], queryFn: admin.models });
  return null;
}
const auditPage = (from: number) => Array.from({ length: 50 }, (_, i) => ({ seq: from - i, at: '2026-11-13T00:00:00Z', type: 't', actor: 'system', target: 'x', payload: '{}' }));

describe('REQ-CH-002 AC1 读取失败可见', () => {
  it.each([
    [403, '没有权限执行该操作'],
    [503, '审计服务暂不可用'],
  ])('shows the server message of a failed read (%i), never a silently empty page', async (status, message) => {
    mockApi({ 'GET /api/admin/models': { status, body: { code: 'x', message } } });
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Probe />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(message)).toBeTruthy();
  });

  it('a failed space config read shows an error instead of an empty form', async () => {
    mockApi({ [`GET /api/admin/spaces/${SPACE}/config`]: { status: 403, body: { code: 'forbidden', message: '没有权限执行该操作' } }, 'GET /api/admin/models': { body: [] } });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite />);
    expect((await screen.findByTestId('config-error')).textContent).toContain('没有权限执行该操作');
  });
});

describe('REQ-CH-002 AC2 租户角色', () => {
  it('changes tenant roles through PUT /roles, shows the server refusal, and keeps one\'s own roles read-only', async () => {
    const calls = mockApi({
      'GET /api/admin/members': {
        body: [
          { id: me.member.id, login: 'dr', displayName: '李医生', status: 'active', tenantRoles: ['tenant_admin'], platformAdmin: false },
          { id: 'm1', login: 'zhang', displayName: '张医生', status: 'active', tenantRoles: ['tenant_admin'], platformAdmin: false },
        ],
      },
      'PUT /api/admin/members/m1/roles': { status: 400, body: { code: 'invalid', message: '租户管理员与审计员不能由同一成员兼任' } },
    });
    renderWith(<MembersPage selfId={me.member.id} />);
    const zhang = within(await screen.findByRole('group', { name: 'zhang 的租户角色' }));
    await userEvent.click(zhang.getByLabelText('审计员'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/admin/members/m1/roles')?.body).toEqual({ tenantRoles: ['tenant_admin', 'auditor'] }));
    expect(await screen.findByText('租户管理员与审计员不能由同一成员兼任')).toBeTruthy();
    const own = within(screen.getByRole('group', { name: 'dr 的租户角色' }));
    expect((own.getByLabelText('审计员') as HTMLInputElement).disabled).toBe(true);
  });
});

describe('REQ-TEN-004 AC3 空间', () => {
  const spaces = [{ id: SPACE, tenantId: me.tenantId, name: '心内科', status: 'active', configRevision: 2, kernelVersion: null }];
  it('lists, creates and disables spaces; the kernel dropdown offers exactly the available versions', async () => {
    const calls = mockApi({
      'GET /api/admin/spaces': { body: spaces },
      'GET /api/admin/kernels': { body: { production: '0.2.2-rc.1', versions: ['0.2.2-rc.1', '0.2.2-rc.2'] } },
      'GET /api/admin/org-units': { body: [] },
      'POST /api/admin/spaces': (body) => ({ status: 201, body: { ...spaces[0], id: SPACE2, name: (body as { name: string }).name } }),
      [`PUT /api/admin/spaces/${SPACE}/status`]: { body: { ...spaces[0], status: 'disabled' } },
      [`PUT /api/admin/spaces/${SPACE}/kernel`]: { body: { ...spaces[0], kernelVersion: '0.2.2-rc.2' } },
    });
    renderWith(<SpacesPage isAdmin ownedSpaces={[]} />);
    expect(await screen.findByText('心内科')).toBeTruthy();
    // Spec 057: the space is created through the placement form (kind, parent and org unit).
    await userEvent.click(screen.getByTestId('space-create'));
    const form = within(await screen.findByTestId('space-placement-form'));
    await userEvent.type(form.getByLabelText('名称'), '神经内科');
    await userEvent.click(form.getByLabelText('空间类型'));
    await userEvent.click(await screen.findByTitle('其他空间'));
    await userEvent.click(form.getByRole('button', { name: '创建空间' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /api/admin/spaces')?.body).toEqual({ name: '神经内科', kind: 'general', parentId: null, orgUnitId: null }));
    await userEvent.click(screen.getByRole('button', { name: '停用' }));
    await waitFor(() => expect(calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/status`)?.body).toEqual({ status: 'disabled' }));
    await userEvent.click(screen.getByRole('combobox', { name: '心内科 的内核版本' }));
    // "跟随生产版本" first, then exactly the available versions.
    expect((await screen.findAllByTitle('跟随生产版本（0.2.2-rc.1）')).length).toBeGreaterThan(0);
    expect(document.querySelectorAll('.ant-select-item-option')).toHaveLength(3);
    expect((await screen.findAllByTitle('0.2.2-rc.1（生产）')).length).toBeGreaterThan(0);
    await userEvent.click(await screen.findByTitle('0.2.2-rc.2'));
    await waitFor(() => expect(calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/kernel`)?.body).toEqual({ kernelVersion: '0.2.2-rc.2' }));
  });

  it('a pinned space can go back to following the production version (null)', async () => {
    const pinned = [{ ...spaces[0], kernelVersion: '0.2.2-rc.2' }];
    const calls = mockApi({
      'GET /api/admin/spaces': { body: pinned },
      'GET /api/admin/kernels': { body: { production: '0.2.2-rc.1', versions: ['0.2.2-rc.1', '0.2.2-rc.2'] } },
      [`PUT /api/admin/spaces/${SPACE}/kernel`]: { body: spaces[0] },
    });
    renderWith(<SpacesPage isAdmin ownedSpaces={[]} />);
    await userEvent.click(await screen.findByRole('combobox', { name: '心内科 的内核版本' }));
    await userEvent.click(await screen.findByTitle('跟随生产版本（0.2.2-rc.1）'));
    await waitFor(() => expect(calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/kernel`)?.body).toEqual({ kernelVersion: null }));
  });

  it('shows space members by name and lets the tenant admin add a member', async () => {
    const calls = mockApi({
      'GET /api/admin/spaces': { body: spaces },
      'GET /api/admin/kernels': { body: { production: 'v', versions: ['v'] } },
      [`GET /api/admin/spaces/${SPACE}/members`]: { body: [{ spaceId: SPACE, memberId: 'm1', roles: ['space_owner'], login: 'zhang', displayName: '张医生' }] },
      'GET /api/admin/members': {
        body: [
          { id: 'm1', login: 'zhang', displayName: '张医生', status: 'active', tenantRoles: [], platformAdmin: false },
          { id: 'm2', login: 'wang', displayName: '王护士', status: 'active', tenantRoles: [], platformAdmin: false },
        ],
      },
      [`PUT /api/admin/spaces/${SPACE}/members/m2`]: { body: { spaceId: SPACE, memberId: 'm2', roles: ['member'] } },
    });
    renderWith(<SpacesPage isAdmin ownedSpaces={[]} />);
    await userEvent.click(await screen.findByRole('button', { name: /成\s*员/ }));
    expect(await screen.findByText(/张医生/)).toBeTruthy();
    await userEvent.click(screen.getByRole('combobox', { name: '选择要加入的成员' }));
    await userEvent.click(await screen.findByTitle('王护士（wang）'));
    await userEvent.click(screen.getByRole('button', { name: /加\s*入/ }));
    await waitFor(() => expect(calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/members/m2`)?.body).toEqual({ roles: ['member'] }));
  });
});

describe('REQ-TEN-004 AC4 工具白名单', () => {
  it('splits each line at the first colon only, so tool names may contain colons; malformed lines are refused', async () => {
    const calls = mockApi({
      [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 1, kernelVersion: null, config } },
      'GET /api/admin/models': { body: [] },
      [`PUT /api/admin/spaces/${SPACE}/config`]: (body) => ({ body: { revision: 2, kernelVersion: null, config: (body as { config: unknown }).config } }),
    });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite />);
    const box = await screen.findByLabelText(/按角色的工具白名单/);
    await userEvent.type(box, '没有冒号的行');
    await userEvent.click(screen.getByRole('button', { name: '保存配置' }));
    expect(await screen.findByText(/无法识别的工具白名单行/)).toBeTruthy();
    expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(false);
    await userEvent.clear(box);
    await userEvent.type(box, 'doctor: lab:query, emr.read');
    await userEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect((calls.find((c) => c.key.startsWith('PUT'))?.body as { config: { toolAllowlist: unknown } } | undefined)?.config.toolAllowlist).toEqual({ doctor: ['lab:query', 'emr.read'] }));
  });
});

describe('REQ-MOD-002 AC5 密钥引用', () => {
  it('composes the tenant-bound OpenBao path from the key name', async () => {
    const calls = mockApi({ 'GET /api/admin/models': { body: [] }, 'PUT /api/admin/models/ds-chat': (body) => ({ body: { name: 'ds-chat', ...(body as object), updatedAt: '2026-11-13T00:00:00Z' } }) });
    renderWith(<ModelsPage canManage tenantId={me.tenantId} />);
    await userEvent.click(await screen.findByRole('button', { name: /添加模型/ }));
    await userEvent.type(screen.getByLabelText('虚拟名'), 'ds-chat');
    await userEvent.type(screen.getByLabelText('后端模型名'), 'deepseek-chat');
    await userEvent.type(screen.getByLabelText('密钥名称'), 'deepseek');
    await userEvent.click(screen.getByRole('button', { name: /^保\s*存$/ }));
    await waitFor(() => expect((calls.find((c) => c.key === 'PUT /api/admin/models/ds-chat')?.body as { keyRef: string } | undefined)?.keyRef).toBe(`openbao:kv/guling/${me.tenantId}/models/deepseek`));
  });
});

describe('REQ-AUD-002 AC7 审计翻页', () => {
  it('pages with the before cursor and goes back', async () => {
    const calls = mockApi({
      'GET /api/admin/members': { body: [] },
      'GET /api/admin/audit?limit=50': { body: auditPage(100) },
      'GET /api/admin/audit?limit=50&before=51': { body: auditPage(50) },
    });
    renderWith(<AuditPage />);
    expect(await screen.findByText('100')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /下一页/ }));
    expect(await screen.findByText('50')).toBeTruthy();
    expect(calls.some((c) => c.key === 'GET /api/admin/audit?limit=50&before=51')).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: /上一页/ }));
    expect(await screen.findByText('100')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'GET /api/admin/audit?limit=50').length).toBeGreaterThanOrEqual(1);
  });
});
