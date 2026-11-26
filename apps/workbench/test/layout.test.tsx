// Spec 042 AC1 / AC12: the three-column layout and the session header's domain-only mark.
import { QueryClient } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { FakeEventSource, me, mockApi, session, SPACE } from './helpers.tsx';
import { myPlugins } from './wb-fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '#/');
});
const app = () => render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
const base = { 'GET /api/me': { body: me }, 'GET /api/approvals?status=pending': { body: [] } };

describe('规格 042 布局', () => {
  it('REQ-CH-008 工作台布局含新会话、插件、设置、会话列表与三个右侧面板', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({ ...base, 'GET /api/sessions': { body: [session({ title: '会话甲' })] }, [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() }, 'GET /api/me/instances': { body: [] } });
    app();
    const nav = await screen.findByTestId('left-nav');
    // Spec 042 2026-11-23 (DSH reference): 新会话, nav items with icons, spaces as folders, settings at the bottom.
    expect(within(nav).getByTestId('nav-new-session').textContent).toContain('新会话');
    expect(within(nav).getByTestId('nav-plugins').textContent).toBe('插件');
    expect(within(nav).getByTestId('nav-settings').getAttribute('aria-label')).toBe('设置');
    expect(within(nav).getAllByTestId('space-folder')[0]!.textContent).toContain('心内科');
    expect(await within(nav).findByText('会话甲')).toBeTruthy();
    expect(screen.getByTestId('landing')).toBeTruthy();
    for (const tab of ['待办', '证据', '技能', '文件']) expect(screen.getByRole('tab', { name: new RegExp(tab) })).toBeTruthy();
    // "+" opens the 开始 page: workspace files, one tile per installed plugin, more tools.
    await userEvent.click(screen.getByTestId('right-add'));
    expect(screen.getByTestId('start-page')).toBeTruthy();
    expect(screen.getAllByTestId('tile-plugin').length).toBe(myPlugins().plugins.length);
    await userEvent.click(screen.getAllByTestId('tile-plugin')[0]!);
    // A plugin without an app opens a compact tab (description and skills; no placeholder for an app).
    expect(screen.getByTestId('plugin-tab')).toBeTruthy();
    expect(screen.queryByText(/即将提供/)).toBeNull();
    await userEvent.click(within(nav).getByTestId('nav-plugins'));
    expect(await screen.findByTestId('plugins-page')).toBeTruthy();
    expect(location.hash).toBe('#/plugins/installed');
    // Settings is a modal with the DSH sections.
    await userEvent.click(within(nav).getByTestId('nav-settings'));
    const settings = await screen.findByTestId('settings-page');
    for (const s of ['账号', '通用设置', '模型', '内置插件', 'Agent 预设']) expect(within(settings).getByRole('tab', { name: s })).toBeTruthy();
    expect(location.hash).toBe('#/settings');
  });

  it('REQ-EGR-005 只限域内的会话在会话头常驻标记', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({ ...base, 'GET /api/sessions': { body: [session({ title: '域内会话', instanceClass: 'personal', domainOnly: true })] }, [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() }, 'GET /api/me/instances': { body: [] }, 'GET /api/sessions/55555555-5555-4555-8555-555555555555/skills': { body: { skills: [], partial: false } } });
    app();
    await userEvent.click((await screen.findAllByText('域内会话'))[0]!);
    expect((await screen.findByTestId('domain-only')).textContent).toBe('本会话只使用域内模型');
    expect(screen.getByTestId('reply-notice')).toBeTruthy();
    // P1-7: one notice only — the header chip; the record does not repeat it.
    FakeEventSource.last!.emit('session.domain-only', 1, { domainOnly: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryAllByTestId('notice').filter((n) => n.textContent?.includes('域内模型'))).toHaveLength(0);
  });
});
