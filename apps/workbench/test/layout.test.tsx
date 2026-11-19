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
    expect(within(nav).getByRole('button', { name: '新建会话' })).toBeTruthy();
    expect(within(nav).getByTestId('nav-plugins').textContent).toBe('插件');
    expect(within(nav).getByTestId('nav-settings').textContent).toBe('设置');
    expect(await within(nav).findByText('会话甲')).toBeTruthy();
    for (const tab of ['skill', '证据', '文件', '待办']) expect(screen.getByRole('tab', { name: new RegExp(tab) })).toBeTruthy();
    await userEvent.click(within(nav).getByTestId('nav-plugins'));
    expect(await screen.findByTestId('plugins-page')).toBeTruthy();
    expect(location.hash).toBe('#/plugins/installed');
    await userEvent.click(within(nav).getByTestId('nav-settings'));
    expect(await screen.findByTestId('settings-page')).toBeTruthy();
    expect(location.hash).toBe('#/settings');
  });

  it('REQ-EGR-005 只限域内的会话在会话头常驻标记', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({ ...base, 'GET /api/sessions': { body: [session({ title: '域内会话', instanceClass: 'personal', domainOnly: true })] }, [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() }, 'GET /api/me/instances': { body: [] }, 'GET /api/sessions/55555555-5555-4555-8555-555555555555/skills': { body: { skills: [], partial: false } } });
    app();
    await userEvent.click((await screen.findAllByText('域内会话'))[0]!);
    expect((await screen.findByTestId('domain-only')).textContent).toBe('本会话只使用域内模型');
    expect(screen.getByTestId('reply-notice')).toBeTruthy();
  });
});
