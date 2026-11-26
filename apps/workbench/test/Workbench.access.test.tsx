// Spec 017 in the workbench page: break-glass in the session header, temporary grants, and the to-do centre's
// member-level signal stream (with the 30-second polling kept as fallback).
import { QueryClient } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { FakeEventSource, SPACE2, grant, me, mockApi, report, session, type Routes } from './helpers.tsx';

// antd keeps `pointer-events: none` while a modal or dropdown animates; on a loaded machine that outlasts the click.
const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

/** Click and paste: typing long Chinese text key by key is slow and adds nothing here. */
const fill = async (el: HTMLElement, text: string) => {
  await userEvent.click(el);
  await userEvent.paste(text);
};

afterEach(() => {
  vi.unstubAllGlobals();
  FakeEventSource.last = undefined;
  FakeEventSource.todo = undefined;
});
const S = '55555555-5555-4555-8555-555555555555';
const app = () => render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
const base = (who: unknown, extra: Routes = {}): Routes => ({ 'GET /api/me': { body: who }, 'GET /api/sessions': { body: [] }, 'GET /api/approvals?status=pending': { body: [] }, ...extra });
const bgSpace = { ...me.spaces[0]!, breakGlassMaxMinutes: 30 };
const meBg = { ...me, spaces: [bgSpace, me.spaces[1]!] };

describe('REQ-TEN-007 规格 017 AC15 会话中的紧急访问', () => {
  it('shows purpose, the red banner while active, ends early, then suggests a new session with the space default purpose', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    let active = true;
    const calls = mockApi(
      base(meBg, {
        'GET /api/sessions': () => ({ body: [session({ title: '抢救', breakGlass: active ? { id: 'b1', sessionId: S, expiresAt } : null, breakGlassUsed: true })] }),
        [`DELETE /api/sessions/${S}/break-glass`]: () => {
          active = false;
          return { status: 204 };
        },
      }),
    );
    app();
    await userEvent.click((await screen.findAllByText('抢救'))[0]!);
    expect(screen.getByTestId('session-header-purpose').textContent).toBe('临床诊疗');
    // 2026-11-26: the header names the session's own space
    expect(screen.getByTestId('session-header-space').textContent).toBe(meBg.spaces[0]!.name);
    expect(await screen.findByTestId('break-glass-banner')).toBeTruthy();
    expect(screen.getByTestId('break-glass-countdown').textContent).toMatch(/^剩余 (09:5\d|10:00)$/);
    expect(screen.getByTestId('session-break-glass')).toBeTruthy(); // red mark in the list
    expect(screen.queryByRole('button', { name: '紧急访问' })).toBeNull(); // no second start while active
    await userEvent.click(screen.getByRole('button', { name: '结束紧急访问' }));
    await waitFor(() => expect(calls.some((c) => c.key === `DELETE /api/sessions/${S}/break-glass`)).toBe(true));
    const es = FakeEventSource.last!;
    es.emit('break-glass.started', 1, { breakGlassId: 'b1', expiresAt });
    es.emit('break-glass.ended', 2, { breakGlassId: 'b1', reason: 'user' });
    await waitFor(() => expect(screen.queryByTestId('break-glass-banner')).toBeNull());
    const ended = await screen.findByTestId('break-glass-ended');
    expect(ended.textContent).toContain('紧急访问期间获取的数据仍在本会话中，建议新建会话继续');
    expect(screen.getByTestId('break-glass-used').textContent).toBe('本会话曾使用紧急访问');
    expect(screen.getAllByTestId('break-glass-mark').map((m) => m.textContent)).toEqual([expect.stringContaining('开始紧急访问'), expect.stringContaining('结束紧急访问')]);
    await userEvent.click(within(ended).getByRole('button', { name: '新建会话' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('radio').filter((r) => (r as HTMLInputElement).checked).map((r) => r.closest('label')!.textContent)).toEqual(['临床诊疗']);
  });

  it('starts from the header button when the space allows it; a 429 shows the server message', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const calls = mockApi(
      base(meBg, {
        'GET /api/sessions': { body: [session({ title: '急诊' })] },
        [`POST /api/sessions/${S}/break-glass`]: { status: 429, body: { code: 'break-glass-rate-limited', message: '24 小时内紧急访问次数已达上限' } },
      }),
    );
    app();
    await userEvent.click((await screen.findAllByText('急诊'))[0]!);
    await userEvent.click(screen.getByRole('button', { name: '紧急访问' }));
    expect(await screen.findByText('本空间上限 30 分钟')).toBeTruthy();
    await fill(screen.getByLabelText('理由'), '急诊抢救需要查看全部患者');
    await userEvent.click(screen.getByRole('button', { name: '确认发起' }));
    expect((await screen.findByTestId('break-glass-error')).textContent).toContain('24 小时内紧急访问次数已达上限');
    expect(calls.filter((c) => c.key.includes('break-glass')).every((c) => c.key === `POST /api/sessions/${S}/break-glass`)).toBe(true);
  });

  it('no start button where the space does not allow break-glass', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi(base(me, { 'GET /api/sessions': { body: [session({ title: '普通' })] } }));
    app();
    await userEvent.click((await screen.findAllByText('普通'))[0]!);
    expect(screen.queryByRole('button', { name: '紧急访问' })).toBeNull();
  });
});

describe('REQ-TEN-004 规格 017 AC1 新建会话默认用途', () => {
  it("the new-session dialog preselects the current space's defaultPurpose", async () => {
    mockApi(base({ ...me, spaces: [{ ...me.spaces[0]!, defaultPurpose: 'qc_audit' }] }));
    app();
    // Spec 042 2026-11-23: the landing's "更多选项…" opens the full dialog.
    await userEvent.click(await screen.findByTestId('landing-options'));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByRole('radio').filter((r) => (r as HTMLInputElement).checked).map((r) => r.closest('label')!.textContent)).toEqual(['质控审计']);
  });
});

describe('REQ-TEN-006 规格 017 AC9 临时授权的空间', () => {
  it('shows the grant expiry for a space entered only through a grant', async () => {
    const until = new Date();
    until.setHours(18, 30, 0, 0);
    mockApi(base({ ...me, currentSpaceId: SPACE2, spaces: [me.spaces[0]!, { ...me.spaces[1]!, grantExpiresAt: until.toISOString() }] }));
    app();
    expect((await screen.findByTestId('grant-expiry')).textContent).toBe('临时授权 · 至 18:30');
  });
});

describe('REQ-APR-001 规格 017 AC17 待办中心', () => {
  it('owners see grant requests, approve with chosen roles; a to-do signal refetches the list', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const owner = { ...me, spaces: [{ ...me.spaces[0]!, roles: ['space_owner'] }] };
    const G = grant().id;
    let pending = [grant()];
    const calls = mockApi(
      base(owner, {
        'GET /api/space-grants?view=managed&status=pending': () => ({ body: pending }),
        [`POST /api/space-grants/${G}/decision`]: () => {
          pending = [];
          return { body: grant({ status: 'approved' }) };
        },
      }),
    );
    app();
    const card = await screen.findByTestId('grant-todo');
    expect(card.textContent).toContain('王医生');
    expect(card.textContent).toContain('会诊需要查看心内科的检验结果');
    expect(card.textContent).toContain('申请时长 4 小时');
    const approve = within(card).getByRole('button', { name: /批\s*准/ });
    expect((approve as HTMLButtonElement).disabled).toBe(true); // a role must be chosen first
    await userEvent.click(within(card).getByLabelText('consultant'));
    await userEvent.click(approve);
    await waitFor(() => expect(calls.find((c) => c.key === `POST /api/space-grants/${G}/decision`)?.body).toEqual({ action: 'approve', roles: ['consultant'] }));
    await waitFor(() => expect(screen.queryByTestId('grant-todo')).toBeNull());

    // Member-level signal: only a refetch, whatever the payload.
    await waitFor(() => expect(FakeEventSource.todo?.url).toBe('/api/me/todo-events'));
    const count = () => calls.filter((c) => c.key === 'GET /api/space-grants?view=managed&status=pending').length;
    const before = count();
    pending = [grant({ id: '12121212-1212-4212-8212-121212121212', memberDisplayName: '钱医生' })];
    FakeEventSource.todo!.emit('todo.changed', 0, { kind: 'space-grant' });
    await waitFor(() => expect(count()).toBeGreaterThan(before));
    expect((await screen.findByTestId('grant-todo')).textContent).toContain('钱医生');
  });

  it('owners reject; the server message is shown when the request was already settled', async () => {
    const owner = { ...me, spaces: [{ ...me.spaces[0]!, roles: ['space_owner'] }] };
    const G = grant().id;
    mockApi(base(owner, { 'GET /api/space-grants?view=managed&status=pending': { body: [grant()] }, [`POST /api/space-grants/${G}/decision`]: { status: 409, body: { code: 'conflict', message: '该申请已被处理或已过期' } } }));
    app();
    const card = await screen.findByTestId('grant-todo');
    await userEvent.click(within(card).getByRole('button', { name: /拒\s*绝/ }));
    expect(await screen.findByText('该申请已被处理或已过期')).toBeTruthy();
  });

  it('auditors without a space still get the to-do centre: overdue reviews only, and 去审查 opens the console report', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    const auditor = { ...me, member: { ...me.member, tenantRoles: ['auditor'] }, currentSpaceId: null, spaces: [] };
    const calls = mockApi(
      base(auditor, {
        'GET /api/break-glass?review=pending&limit=200': { body: [report(), report({ id: 'active-one', active: true, overdue: false, endedAt: null, endReason: null, memberDisplayName: '孙医生' })] },
        'GET /api/admin/audit?limit=50': { body: [] },
        'GET /api/admin/members': { body: [] },
      }),
    );
    app();
    expect(await screen.findByText('您还没有加入任何空间，请联系管理员')).toBeTruthy();
    const cards = await screen.findAllByTestId('review-todo');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.textContent).toContain('赵医生');
    expect(cards[0]!.textContent).not.toContain('急诊抢救'); // no reason in the to-do card
    await waitFor(() => expect(FakeEventSource.todo).toBeDefined());
    const count = () => calls.filter((c) => c.key === 'GET /api/break-glass?review=pending&limit=200').length;
    const before = count();
    FakeEventSource.todo!.emit('todo.changed', 0, { kind: 'break-glass-review' });
    await waitFor(() => expect(count()).toBeGreaterThan(before));
    await userEvent.click(within(cards[0]!).getByRole('button', { name: '去审查' }));
    expect(await screen.findByTestId('console-page')).toBeTruthy();
    expect(location.hash).toBe('#/console/break-glass');
    expect(await screen.findByTestId('break-glass-member')).toBeTruthy();
    history.replaceState(null, '', '#/');
  });
});
