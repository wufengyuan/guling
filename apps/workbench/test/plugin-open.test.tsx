// Spec 051 (2026-11-27 fix): opening a plugin that has an app always leads to its runnable panel — never the static
// description card — whether or not a session is open, and even when the open session was interrupted.
import { QueryClient } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { appHostOf, appPanelState, canHostApps, decideOpen, hasBrowserModule, latestHost } from '../src/plugin-apps/open-plugin.ts';
import { FakeEventSource, me, mockApi, session, SPACE, SPACE2, type Routes } from './helpers.tsx';
import { detail, ENTRY, myPlugins, plugin } from './wb-fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '#/');
});

const s = (over: Record<string, unknown>) => ({ id: 'x', spaceId: SPACE, status: 'active', createdAt: '2026-11-27T00:00:00Z', instanceClass: 'personal', ...over });

describe('打开插件的判定（规格 051 2026-11-27 修复）', () => {
  it('浏览器模块由市场元数据判定，不依赖实例上的应用列表', () => {
    expect(hasBrowserModule({ contentKinds: ['browser-module', 'host-code'] })).toBe(true);
    expect(hasBrowserModule({ contentKinds: ['host-code', 'skill'] })).toBe(false);
    expect(hasBrowserModule({})).toBe(false);
  });

  it('只有本人个人实例或创作实例上、未中断未结束的会话能承载插件界面', () => {
    expect(canHostApps(s({}))).toBe(true);
    expect(canHostApps(s({ status: 'starting' }))).toBe(true);
    expect(canHostApps(s({ kind: 'authoring', instanceClass: 'authoring' }))).toBe(true);
    for (const bad of [{ status: 'interrupted' }, { status: 'closed' }, { instanceClass: 'space' }, { instanceClass: 'trial' }, { instanceClass: null }]) expect(canHostApps(s(bad))).toBe(false);
    expect(canHostApps(undefined)).toBe(false);
  });

  it('当前会话能承载就用它；否则用本空间最近的可用个人会话（不用创作会话、其他空间与已中断的会话）', () => {
    const older = s({ id: 'older', createdAt: '2026-11-25T00:00:00Z' });
    const newer = s({ id: 'newer', createdAt: '2026-11-26T00:00:00Z' });
    const list = [older, newer, s({ id: 'dead', status: 'interrupted', createdAt: '2026-11-27T09:00:00Z' }), s({ id: 'auth', kind: 'authoring', instanceClass: 'authoring', createdAt: '2026-11-27T10:00:00Z' }), s({ id: 'other', spaceId: SPACE2, createdAt: '2026-11-27T11:00:00Z' })];
    expect(latestHost(list, SPACE)?.id).toBe('newer');
    expect(appHostOf({ current: older, sessions: list, spaceId: SPACE })?.id).toBe('older');
    expect(appHostOf({ current: s({ id: 'dead', status: 'interrupted' }), sessions: list, spaceId: SPACE })?.id).toBe('newer');
    expect(appHostOf({ current: undefined, sessions: list, spaceId: SPACE })?.id).toBe('newer');
    expect(appHostOf({ current: undefined, sessions: [list[2]!], spaceId: SPACE })).toBeUndefined();
    expect(latestHost(list, undefined)).toBeUndefined();
  });

  it('有界面的插件：有承载会话就打开界面，没有就先启动会话；只有没有界面的插件才显示静态卡片', () => {
    const app = { contentKinds: ['browser-module'] };
    expect(decideOpen({ plugin: app, live: false, host: s({ id: 'h' }) })).toEqual({ kind: 'app', sessionId: 'h' });
    expect(decideOpen({ plugin: app, live: false, host: undefined })).toEqual({ kind: 'start-session' });
    // Listed by the instance (e.g. an authoring draft without market metadata): an app as well.
    expect(decideOpen({ plugin: {}, live: true, host: s({ id: 'h' }) })).toEqual({ kind: 'app', sessionId: 'h' });
    expect(decideOpen({ plugin: { contentKinds: ['skill'] }, live: false, host: s({ id: 'h' }) })).toEqual({ kind: 'static' });
  });

  it('界面标签在应用列表到来前显示启动中；列表出错显示原因（可重试）；列表里没有才说未加载', () => {
    expect(appPanelState({ hostStarting: false, listStatus: 'pending', fetching: true, listed: false })).toEqual({ kind: 'starting' });
    expect(appPanelState({ hostStarting: true, listStatus: 'success', fetching: false, listed: false })).toEqual({ kind: 'starting' });
    expect(appPanelState({ hostStarting: false, listStatus: 'error', listError: '服务不可用', fetching: false, listed: false })).toEqual({ kind: 'error', message: '服务不可用' });
    expect(appPanelState({ hostStarting: false, listStatus: 'error', fetching: true, listed: false })).toEqual({ kind: 'starting' });
    expect(appPanelState({ hostStarting: false, listStatus: 'success', fetching: false, listed: false })).toEqual({ kind: 'missing' });
    expect(appPanelState({ hostStarting: false, listStatus: 'success', fetching: false, listed: true })).toEqual({ kind: 'ready' });
  });
});

const APP_PLUGIN = plugin({ installId: 'i-app', packageName: '@guling-fixture/dsh-pipeline-demo', title: '医疗数据治理流水线（演示）', contentKinds: ['browser-module', 'host-code'], skills: [] });
const DEAD = session({ title: '旧会话', status: 'interrupted', instanceClass: 'personal' });
const NEW_ID = '66666666-6666-4666-8666-666666666666';
const base: Routes = {
  'GET /api/me': { body: me },
  'GET /api/approvals?status=pending': { body: [] },
  [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins({ plugins: [APP_PLUGIN] }) },
  'GET /api/me/instances': { body: [] },
  [`GET /api/sessions/${DEAD.id}/skills`]: { body: { skills: [], partial: false } },
};
const app = () => render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
async function openFromStartPage() {
  await userEvent.click((await screen.findAllByText('旧会话'))[0]!);
  await userEvent.click(screen.getByTestId('right-add'));
  await userEvent.click(await screen.findByText('医疗数据治理流水线（演示）'));
}

describe('在已中断的会话中打开有界面的插件', () => {
  it('没有可用会话：先为插件启动一个个人会话，显示「正在启动插件…」，随后打开界面而不是静态卡片', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    let created = false;
    const calls = mockApi({
      ...base,
      'GET /api/sessions': () => ({ body: created ? [session({ id: NEW_ID, instanceClass: 'personal', createdAt: '2026-11-27T01:00:00Z' }), DEAD] : [DEAD] }),
      'POST /api/sessions': () => ((created = true), { status: 201, body: session({ id: NEW_ID, instanceClass: 'personal', createdAt: '2026-11-27T01:00:00Z' }) }),
      [`GET /api/sessions/${NEW_ID}/plugin-apps`]: { body: { apps: [{ id: '@guling-fixture/dsh-pipeline-demo', title: '医疗数据治理流水线（演示）', version: '1.0.0' }] } },
    });
    app();
    await openFromStartPage();
    expect(screen.queryByTestId('plugin-tab')).toBeNull();
    expect(screen.getByTestId('plugin-app-starting').textContent).toContain('正在启动插件');
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/sessions')).toBe(true));
    expect(calls.find((c) => c.key === 'POST /api/sessions')!.body).toEqual({ spaceId: SPACE, purpose: 'clinical' });
    // The new session's app list is asked for; the tab waits for the app instead of falling back to the static card.
    await waitFor(() => expect(calls.some((c) => c.key === `GET /api/sessions/${NEW_ID}/plugin-apps`)).toBe(true));
    // Listed: the app's live frame opens (its module is probed first).
    expect(await screen.findByTestId('plugin-app-opening')).toBeTruthy();
    expect(screen.queryByTestId('plugin-tab')).toBeNull();
    expect(screen.getByRole('tab', { name: /医疗数据治理流水线/ })).toBeTruthy();
  });

  it('启动会话失败：显示中文原因与「重试」', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({ ...base, 'GET /api/sessions': { body: [DEAD] }, 'POST /api/sessions': { status: 429, body: { code: 'personal-instance-limit', message: '个人实例名额已满' } } });
    app();
    await openFromStartPage();
    expect((await screen.findByTestId('plugin-app-start-error')).textContent).toContain('个人实例名额已满');
    expect(screen.getByTestId('plugin-app-retry').textContent).toMatch(/重\s*试/);
    expect(screen.queryByTestId('plugin-tab')).toBeNull();
  });

  it('本空间有其他可用个人会话：直接用它；应用列表出错时显示原因与「重试」，重试后再请求列表', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const LIVE = session({ id: NEW_ID, title: '活会话', instanceClass: 'personal', createdAt: '2026-11-12T00:00:00Z' });
    const calls = mockApi({ ...base, 'GET /api/sessions': { body: [DEAD, LIVE] }, [`GET /api/sessions/${NEW_ID}/plugin-apps`]: { status: 503, body: { code: 'plugin-app-unavailable', message: '插件界面暂不可用，请稍后再试' } } });
    app();
    await openFromStartPage();
    expect((await screen.findByTestId('plugin-app-list-error')).textContent).toContain('插件界面暂不可用');
    expect(calls.some((c) => c.key === 'POST /api/sessions')).toBe(false);
    const before = calls.filter((c) => c.key === `GET /api/sessions/${NEW_ID}/plugin-apps`).length;
    await userEvent.click(screen.getByTestId('plugin-app-retry'));
    await waitFor(() => expect(calls.filter((c) => c.key === `GET /api/sessions/${NEW_ID}/plugin-apps`).length).toBeGreaterThan(before));
    expect(screen.queryByTestId('plugin-tab')).toBeNull();
  });

  it('没有界面的插件仍打开静态说明卡片', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({ ...base, [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() }, 'GET /api/sessions': { body: [DEAD] } });
    app();
    await userEvent.click((await screen.findAllByText('旧会话'))[0]!);
    await userEvent.click(screen.getByTestId('right-add'));
    await userEvent.click(await screen.findByText('示例插件'));
    expect(screen.getByTestId('plugin-tab')).toBeTruthy();
  });
});

describe('从插件详情页打开有界面的插件（没有选中会话）', () => {
  it('「打开」按钮按浏览器模块显示；用本空间最近的可用个人会话打开界面，不切换主区', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    history.replaceState(null, '', `#/plugins/tenant/${ENTRY}`);
    const LIVE = session({ id: NEW_ID, title: '活会话', instanceClass: 'personal' });
    const calls = mockApi({
      ...base,
      'GET /api/sessions': { body: [LIVE] },
      [`GET /api/market/entries/tenant/${ENTRY}`]: { body: detail({ packageName: APP_PLUGIN.packageName, title: APP_PLUGIN.title }) },
      [`GET /api/sessions/${NEW_ID}/plugin-apps`]: { body: { apps: [] } },
    });
    app();
    await userEvent.click(await screen.findByTestId('detail-open'));
    await waitFor(() => expect(calls.some((c) => c.key === `GET /api/sessions/${NEW_ID}/plugin-apps`)).toBe(true));
    expect(screen.getByTestId('plugin-detail')).toBeTruthy();
    expect(await screen.findByTestId('plugin-app-missing')).toBeTruthy();
    expect(screen.queryByTestId('plugin-tab')).toBeNull();
    expect(calls.some((c) => c.key === 'POST /api/sessions')).toBe(false);
  });
});
