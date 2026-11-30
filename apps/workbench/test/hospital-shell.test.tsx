// Spec 057 P0 part 2: the hospital workbench shell — top bar, 「医院版导航」 (tenant setting), the search entry (Ctrl K),
// 长者模式 (per member) and the console switch. Synthetic data only.
import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { TenantSettingsPage } from '../src/console/TenantSettingsPage.tsx';
import { SettingsPage } from '../src/settings/SettingsPage.tsx';
import { memberIdentity } from '../src/shell/TopBar.tsx';
import { approval, FakeEventSource, me, mockApi, renderWith, session, SPACE, SPACE2 } from './helpers.tsx';
import { myPlugins } from './wb-fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '#/');
  localStorage.clear();
  document.documentElement.classList.remove('gl-elder');
});

const hospitalMe = (member: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ ...me, member: { ...me.member, ...member }, tenant: { name: '示例医院', workbenchNav: 'hospital' }, ...extra });
const app = () => render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
const routes = (meBody: unknown, extra: Record<string, unknown> = {}) => ({
  'GET /api/me': { body: meBody },
  'GET /api/approvals?status=pending': { body: [] },
  'GET /api/sessions': { body: [session({ title: '查房小结' }), session({ id: '77777777-7777-4777-8777-777777777777', spaceId: SPACE2, title: '出院随访名单' })] },
  [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
  'GET /api/me/instances': { body: [] },
  ...extra,
});

describe('规格 057 医院版工作台外壳', () => {
  it('REQ-CH-008 非医院租户保持 DSH 式布局：无顶栏、侧栏不变', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi(routes({ ...me, tenant: { name: '示例单位', workbenchNav: 'standard' } }));
    app();
    const nav = await screen.findByTestId('left-nav');
    expect(within(nav).getByTestId('nav-new-session').textContent).toContain('新会话');
    expect(within(nav).getByTestId('nav-plugins')).toBeTruthy();
    expect(within(nav).queryByTestId('hospital-nav')).toBeNull();
    expect(screen.queryByTestId('top-bar')).toBeNull();
    // Ctrl K does nothing without the hospital shell.
    fireEvent.keyDown(window, { code: 'KeyK', key: 'k', ctrlKey: true });
    expect(screen.queryByTestId('command-palette')).toBeNull();
  });

  it('REQ-CH-008 医院版导航按原型顺序排列，入口页可打开', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi(routes(hospitalMe()));
    app();
    const nav = await screen.findByTestId('left-nav');
    const hn = within(nav).getByTestId('hospital-nav');
    expect([...hn.querySelectorAll('button')].map((b) => b.textContent?.replace('⌥N', '').trim())).toEqual(['新建任务', '我的患者', '重点关注', '定时任务', '资料库', '更多']);
    // 空间 (the spaces section) and 任务历史 below it.
    expect(within(nav).getByText('空间')).toBeTruthy();
    expect(within(nav).getAllByTestId('space-folder')).toHaveLength(2);
    expect(within(nav).getByTestId('nav-history').compareDocumentPosition(within(nav).getAllByTestId('space-folder')[1]!) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

    await userEvent.click(within(nav).getByTestId('nav-patients'));
    expect((await screen.findByTestId('hospital-page-patients')).textContent).toContain('患者插件');
    expect(location.hash).toBe('#/h/patients');
    await userEvent.click(screen.getByTestId('patients-discover'));
    expect(location.hash).toBe('#/plugins/discover');

    await userEvent.click(within(nav).getByTestId('nav-bookmarks'));
    expect((await screen.findByTestId('hospital-page-bookmarks')).textContent).toContain('即将提供');

    await userEvent.click(within(nav).getByTestId('nav-automation'));
    expect(await screen.findByTestId('automation-page')).toBeTruthy();

    await userEvent.click(within(nav).getByTestId('nav-library'));
    expect(await screen.findByTestId('library-artifacts')).toBeTruthy();
    // A member without a managed space sees no console link for the knowledge base.
    expect(within(screen.getByTestId('library-knowledge')).queryByTestId('library-open-knowledge')).toBeNull();

    await userEvent.click(within(nav).getByTestId('nav-history'));
    const history = await screen.findByTestId('history-list');
    expect(history.textContent).toContain('心内科');
    expect(history.textContent).toContain('神经内科');
    expect(within(history).getByText('出院随访名单')).toBeTruthy();

    await userEvent.click(within(nav).getByTestId('nav-more'));
    for (const id of ['more-agents', 'more-mdt', 'more-cockpit', 'more-plugins']) expect(await screen.findByTestId(id)).toBeTruthy();
    expect(screen.queryByTestId('more-console')).toBeNull();
    await userEvent.click(screen.getByTestId('more-mdt'));
    expect((await screen.findByTestId('hospital-page-mdt')).textContent).toContain('会诊秘书');
  });

  it('REQ-CH-008 顶栏：院区显示租户名，铃铛计待办，身份带科室与职称', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi(routes(hospitalMe({ title: '主治医师' }, { orgUnit: { id: '88888888-8888-4888-8888-888888888888', name: '呼吸与危重症医学科' } }), { 'GET /api/approvals?status=pending': { body: [approval()] } }));
    app();
    const bar = await screen.findByTestId('top-bar');
    expect(within(bar).getByTestId('campus-switch').textContent).toContain('示例医院');
    expect(within(bar).getByTestId('top-identity').textContent).toBe('李李医生呼吸与危重症医学科主治医师');
    await waitFor(() => expect(within(bar).getByText('1')).toBeTruthy());
    await userEvent.click(within(bar).getByTestId('campus-switch'));
    expect(await screen.findByTestId('campus-pending')).toBeTruthy();
    // The bell opens the to-do list in the right panel.
    await userEvent.click(screen.getByTestId('right-toggle'));
    expect(screen.queryByRole('tab', { name: /待办/ })).toBeNull();
    await userEvent.click(within(bar).getByTestId('top-bell'));
    expect(screen.getByRole('tab', { name: /待办/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('REQ-CH-008 身份缺少科室与职称时只显示姓名', () => {
    expect(memberIdentity(me as never)).toEqual({ name: '李医生' });
    expect(memberIdentity({ ...me, orgUnit: null, member: { ...me.member, title: null } } as never)).toEqual({ name: '李医生' });
    expect(memberIdentity({ ...me, orgUnit: { id: 'u', name: '心内科' }, member: { ...me.member, title: '  ' } } as never)).toEqual({ name: '李医生', department: '心内科' });
  });

  it('REQ-CH-008 Ctrl K 打开搜索：提示患者搜索需接入插件，可找到并打开任务', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi(routes(hospitalMe(), { 'GET /api/sessions/77777777-7777-4777-8777-777777777777/events': { body: [] } }));
    app();
    await screen.findByTestId('top-bar');
    fireEvent.keyDown(window, { code: 'KeyK', key: 'k', ctrlKey: true });
    const palette = await screen.findByTestId('command-palette');
    expect(within(palette).getByTestId('palette-patient-note').textContent).toBe('患者搜索需接入患者插件');
    // Sessions, the space's plugins and the spaces are listed.
    await waitFor(() => expect(within(palette).getAllByTestId('palette-item').length).toBe(2 + myPlugins().plugins.length + 2));
    await userEvent.type(within(palette).getByTestId('palette-input'), '随访');
    expect(within(palette).getAllByTestId('palette-item').map((x) => x.textContent)).toEqual(['出院随访名单神经内科']);
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByTestId('session-header')).toBeTruthy();
    expect(screen.getByTestId('session-header').textContent).toContain('出院随访名单');
    // The top bar's entry opens it too.
    await userEvent.click(screen.getByTestId('top-search'));
    expect(await screen.findByTestId('command-palette')).toBeTruthy();
  });
});

describe('规格 057 长者模式', () => {
  it('REQ-CH-008 设置 › 通用中开关长者模式，按成员保存并作用于整个页面', async () => {
    mockApi({ 'GET /api/me/instances': { body: [] }, [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() } });
    renderWith(<SettingsPage spaceId={SPACE} me={me as never} />);
    const sw = within(await screen.findByTestId('elder-mode')).getByRole('switch');
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await userEvent.click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem(`guling.elder.${me.member.id}`)).toBe('1');
    expect(localStorage.getItem('guling.elder.someone-else')).toBeNull();
    await userEvent.click(sw);
    expect(localStorage.getItem(`guling.elder.${me.member.id}`)).toBeNull();
  });

  it('REQ-CH-008 已开启长者模式的成员登录后页面放大', async () => {
    localStorage.setItem(`guling.elder.${me.member.id}`, '1');
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi(routes(me));
    app();
    await screen.findByTestId('left-nav');
    expect(document.documentElement.classList.contains('gl-elder')).toBe(true);
  });
});

describe('规格 057 控制台 › 租户设置', () => {
  it('REQ-CH-008 租户管理员切换工作台导航样式', async () => {
    const calls = mockApi({
      'GET /api/me': { body: hospitalMe() },
      'PUT /api/admin/tenant/navigation': (body) => ({ body: { name: '示例医院', workbenchNav: (body as { workbenchNav: string }).workbenchNav } }),
      'GET /api/admin/tenant/retention': { body: { sessionRetentionDays: null, sessionPendingRetentionDays: null, sessionPurgeNotBefore: null } },
    });
    renderWith(<TenantSettingsPage canEdit />);
    const setting = await screen.findByTestId('workbench-nav-setting');
    const hospital = await within(setting).findByRole('radio', { name: '医院版导航' });
    await waitFor(() => expect((hospital as HTMLInputElement).checked).toBe(true));
    await userEvent.click(within(setting).getByRole('radio', { name: 'DSH 式（默认）' }));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/admin/tenant/navigation')?.body).toEqual({ workbenchNav: 'standard' }));
  });

  it('REQ-CH-008 非租户管理员只读', async () => {
    mockApi({ 'GET /api/me': { body: hospitalMe() }, 'GET /api/admin/tenant/retention': { body: { sessionRetentionDays: null, sessionPendingRetentionDays: null, sessionPurgeNotBefore: null } } });
    renderWith(<TenantSettingsPage canEdit={false} />);
    const radio = await within(await screen.findByTestId('workbench-nav-setting')).findByRole('radio', { name: '医院版导航' });
    expect((radio as HTMLInputElement).disabled).toBe(true);
  });
});
