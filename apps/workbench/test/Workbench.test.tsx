import { QueryClient } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { FakeEventSource, SPACE2, approval, me, mockApi, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const meOf = (name: string) => ({ ...me, member: { ...me.member, displayName: name } });
const app = () => render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);

describe('REQ-CH-001 AC2 空间切换', () => {
  it('switches space through PUT /api/me/space and shows that space only', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const calls = mockApi({
      'GET /api/me': { body: me },
      'GET /api/sessions': { body: [session({ title: '心内科的会话' }), session({ id: '77777777-7777-4777-8777-777777777777', spaceId: SPACE2, title: '神经内科的会话' })] },
      'GET /api/approvals?status=pending': { body: [] },
      'PUT /api/me/space': { status: 204 },
    });
    app();
    expect(await screen.findByText('心内科的会话')).toBeTruthy();
    expect(screen.queryByText('神经内科的会话')).toBeNull();
    await userEvent.click(screen.getByRole('combobox', { name: '空间' }));
    await userEvent.click(await screen.findByTitle('神经内科'));
    expect(await screen.findByText('神经内科的会话')).toBeTruthy();
    expect(calls.find((c) => c.key === 'PUT /api/me/space')?.body).toEqual({ spaceId: SPACE2 });
  });

  it('tells members without a space to contact an administrator', async () => {
    mockApi({ 'GET /api/me': { body: { ...me, currentSpaceId: null, spaces: [] } }, 'GET /api/sessions': { body: [] }, 'GET /api/approvals?status=pending': { body: [] } });
    app();
    expect(await screen.findByText('您还没有加入任何空间，请联系管理员')).toBeTruthy();
  });
});

describe('REQ-CH-001 AC5 流式对话（工作台内）', () => {
  it('opens the stream of the selected session, renders streamed replies and becomes read-only on close', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const calls = mockApi({
      'GET /api/me': { body: me },
      'GET /api/sessions': { body: [session({ title: '胸痛患者评估' })] },
      'GET /api/approvals?status=pending': { body: [approval()] },
      'POST /api/sessions/55555555-5555-4555-8555-555555555555/messages': { status: 202, body: { queued: 1 } },
    });
    app();
    await userEvent.click((await screen.findAllByText('胸痛患者评估'))[0]!);
    await waitFor(() => expect(FakeEventSource.last?.url).toBe('/api/sessions/55555555-5555-4555-8555-555555555555/events'));
    const es = FakeEventSource.last!;
    es.listeners.get('open')?.(new Event('open'));
    es.emit('user.message', 1, { text: '患者胸痛两小时' });
    es.emit('message.delta', 2, { text: '建议立即' });
    es.emit('message.delta', 3, { text: '查心电图' });
    expect(await screen.findByText('建议立即查心电图')).toBeTruthy();
    expect(screen.getByText('正在回复')).toBeTruthy();
    expect(within(screen.getByTestId('connection')).getByText('已连接')).toBeTruthy();
    es.emit('turn.end', 4, { stopReason: 'end_turn' });
    es.emit('session.closed', 5, { reason: '会话已关闭' });
    expect(await screen.findByTestId('readonly')).toBeTruthy();
    expect(within(screen.getByTestId('connection')).getByText('已断开（会话已结束）')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'GET /api/approvals?status=pending').length).toBeGreaterThan(1); // terminal event refreshed to-dos
  });
});

describe('REQ-CH-001 AC8 / AC10 / AC1 刷新、断开与登出', () => {
  it('to-do events of the open session refresh the to-do list', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const calls = mockApi({ 'GET /api/me': { body: me }, 'GET /api/sessions': { body: [session({ title: '会话甲' })] }, 'GET /api/approvals?status=pending': { body: [] } });
    app();
    await userEvent.click((await screen.findAllByText('会话甲'))[0]!);
    await waitFor(() => expect(FakeEventSource.last).toBeDefined());
    const count = () => calls.filter((c) => c.key === 'GET /api/approvals?status=pending').length;
    const before = count();
    FakeEventSource.last!.emit('user.message', 1, { text: 'x' });
    FakeEventSource.last!.emit('approval.requested', 2, { approvalId: 'a1', kind: 'question', title: 't', question: 'q', expiresAt: 'x' });
    await waitFor(() => expect(count()).toBeGreaterThan(before));
    const mid = count();
    FakeEventSource.last!.emit('approval.resolved', 3, { approvalId: 'a1', status: 'answered', answer: 'y', delivered: true });
    await waitFor(() => expect(count()).toBeGreaterThan(mid));
  });

  it('a stream closed because the login ended returns to the login page', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    let loggedIn = true;
    mockApi({
      'GET /api/me': () => (loggedIn ? { body: me } : { status: 401, body: { code: 'unauthenticated', message: '请先登录' } }),
      'GET /api/sessions': { body: [session({ title: '会话乙' })] },
      'GET /api/approvals?status=pending': { body: [] },
    });
    app();
    await userEvent.click((await screen.findAllByText('会话乙'))[0]!);
    await waitFor(() => expect(FakeEventSource.last).toBeDefined());
    loggedIn = false;
    const es = FakeEventSource.last!;
    es.readyState = 2;
    es.listeners.get('error')?.(new Event('error'));
    await waitFor(() => expect(screen.getByLabelText('租户代码')).toBeTruthy());
  });

  it('logging out drops cached data: the next doctor never sees the previous doctor\'s sessions', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    let user: 'A' | 'B' | null = 'A';
    mockApi({
      'GET /api/me': () => (user === null ? { status: 401, body: { code: 'unauthenticated', message: '请先登录' } } : { body: meOf(user === 'A' ? '医生甲' : '医生乙') }),
      'GET /api/sessions': () => (user === 'A' ? { body: [session({ title: '甲的会话' })] } : { body: [] }),
      'GET /api/approvals?status=pending': { body: [] },
      'POST /api/auth/logout': () => {
        user = null;
        return { status: 204 };
      },
      'POST /api/auth/login': () => {
        user = 'B';
        return { body: meOf('医生乙') };
      },
    });
    app();
    expect(await screen.findByText('甲的会话')).toBeTruthy();
    await userEvent.click(screen.getByTestId('user-menu'));
    await userEvent.click(await screen.findByText('退出登录'));
    await userEvent.type(await screen.findByLabelText('租户代码'), 't');
    await userEvent.type(screen.getByLabelText('账号'), 'b');
    await userEvent.type(screen.getByLabelText('密码'), 'p');
    // Render the login submit and watch every frame until B's workbench appears: A's session must never show.
    const seen: boolean[] = [];
    const observer = new MutationObserver(() => seen.push(document.body.textContent?.includes('甲的会话') ?? false));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    await userEvent.click(screen.getByRole('button', { name: /^登\s*录$/ }));
    expect(await screen.findByText('医生乙')).toBeTruthy();
    await waitFor(() => expect(screen.queryAllByText('从左侧选择一个会话，或新建会话').length).toBeGreaterThan(0));
    observer.disconnect();
    expect(seen.some(Boolean)).toBe(false);
  });
});


describe('REQ-CH-002 AC1 管理入口', () => {
  it.each([
    ['plain member', { ...me }, false],
    ['tenant admin', { ...me, member: { ...me.member, tenantRoles: ['tenant_admin'] } }, true],
    ['auditor', { ...me, member: { ...me.member, tenantRoles: ['auditor'] } }, true],
    ['space owner', { ...me, spaces: [{ ...me.spaces[0]!, roles: ['space_owner'] }] }, true],
  ])('the sidebar shows 管理 only to those with a console page (%s)', async (_who, who, shown) => {
    mockApi({ 'GET /api/me': { body: who }, 'GET /api/sessions': { body: [] }, 'GET /api/approvals?status=pending': { body: [] } });
    app();
    expect(await screen.findByText(me.member.displayName)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /管\s*理/ }) !== null).toBe(shown);
  });
});
