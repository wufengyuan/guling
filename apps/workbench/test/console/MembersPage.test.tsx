import { screen, waitFor, within } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { Modal } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MembersPage } from '../../src/console/MembersPage.tsx';
import { me, mockApi, renderWith } from '../helpers.tsx';

// antd keeps `pointer-events: none` while a modal animates; on a loaded machine that outlasts the click.
const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

afterEach(() => {
  Modal.destroyAll(); // static confirm dialogs live outside the rendered tree
  vi.unstubAllGlobals();
});

const member = (over: Record<string, unknown> = {}) => ({ id: 'm1', login: 'zhang', displayName: '张医生', status: 'active', tenantRoles: [], platformAdmin: false, ssoEnabled: false, ...over });
const disabled = (el: HTMLElement) => el.hasAttribute('disabled') || el.className.includes('disabled');
const ssoSwitch = (login: string) => screen.getByRole('switch', { name: `${login} 的单位账号登录` });

describe('REQ-TEN-003 规格 016 AC10 仅单位账号登录', () => {
  it('creates a member without a password and shows no initial password', async () => {
    const calls = mockApi({
      'GET /api/admin/members': { body: [member()] },
      'POST /api/admin/members': (body) => ({ status: 201, body: member({ id: 'm2', login: (body as { login: string }).login, displayName: '李医生' }) }),
    });
    renderWith(<MembersPage selfId={me.member.id} />);
    expect(await screen.findByText('张医生')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '添加成员' }));
    await userEvent.type(screen.getByLabelText('登录名'), 'li');
    await userEvent.type(screen.getByLabelText('姓名'), '李医生');
    await userEvent.click(screen.getByLabelText('仅单位账号登录（不设口令）'));
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/admin/members')).toBe(true));
    const sent = calls.find((c) => c.key === 'POST /api/admin/members')!.body as Record<string, unknown>;
    expect(sent).toEqual({ login: 'li', displayName: '李医生', tenantRoles: [] });
    expect(sent).not.toHaveProperty('password');
    expect(await screen.findByText(/已创建 li（未设口令）/)).toBeTruthy();
    expect(screen.queryByTestId('initial-password')).toBeNull();
  });
});

describe('REQ-TEN-003 规格 016 AC6 成员单位账号登录开关', () => {
  it('turning it on calls the API and reflects the server answer', async () => {
    let enabled = false;
    const calls = mockApi({
      'GET /api/admin/members': () => ({ body: [member({ ssoEnabled: enabled })] }),
      'PUT /api/admin/members/m1/sso': (b) => ((enabled = (b as { enabled: boolean }).enabled), { body: member({ ssoEnabled: enabled }) }),
    });
    renderWith(<MembersPage selfId={me.member.id} />);
    await screen.findByText('张医生');
    expect(ssoSwitch('zhang').getAttribute('aria-checked')).toBe('false');
    await userEvent.click(ssoSwitch('zhang'));
    await waitFor(() => expect(calls.filter((c) => c.key === 'PUT /api/admin/members/m1/sso').map((c) => c.body)).toEqual([{ enabled: true }]));
    await waitFor(() => expect(ssoSwitch('zhang').getAttribute('aria-checked')).toBe('true'));
  });

  it('shows the server message on 409', async () => {
    mockApi({
      'GET /api/admin/members': { body: [member()] },
      'PUT /api/admin/members/m1/sso': { status: 409, body: { code: 'conflict', message: '特权成员不能开启单位账号登录' } },
    });
    renderWith(<MembersPage selfId={me.member.id} />);
    await screen.findByText('张医生');
    await userEvent.click(ssoSwitch('zhang'));
    expect(await screen.findByText('特权成员不能开启单位账号登录')).toBeTruthy();
  });

  it('is disabled, with an explanation, for platform and tenant administrators', async () => {
    mockApi({
      'GET /api/admin/members': {
        body: [member({ id: 'a1', login: 'admin', displayName: '管理员', tenantRoles: ['tenant_admin'] }), member({ id: 'p1', login: 'root', displayName: '平台', platformAdmin: true }), member({ id: 'u1', login: 'aud', displayName: '审计员甲', tenantRoles: ['auditor'] })],
      },
    });
    renderWith(<MembersPage selfId={me.member.id} />);
    await screen.findByText('管理员');
    expect(disabled(ssoSwitch('admin'))).toBe(true);
    expect(disabled(ssoSwitch('root'))).toBe(true);
    expect(disabled(ssoSwitch('aud'))).toBe(false);
    await userEvent.hover(ssoSwitch('admin').parentElement!);
    expect(await screen.findByText('管理员账号不使用单位账号登录')).toBeTruthy();
  });

  it('turning it off asks first, saying the sessions will end; cancelling sends nothing', async () => {
    let enabled = true;
    const calls = mockApi({
      'GET /api/admin/members': () => ({ body: [member({ ssoEnabled: enabled })] }),
      'PUT /api/admin/members/m1/sso': (b) => ((enabled = (b as { enabled: boolean }).enabled), { body: member({ ssoEnabled: enabled }) }),
    });
    renderWith(<MembersPage selfId={me.member.id} />);
    await screen.findByText('张医生');
    await waitFor(() => expect(ssoSwitch('zhang').getAttribute('aria-checked')).toBe('true'));
    const puts = () => calls.filter((c) => c.key === 'PUT /api/admin/members/m1/sso');

    await userEvent.click(ssoSwitch('zhang'));
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/全部会话将被结束/)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }));
    expect(puts()).toEqual([]);
    expect(ssoSwitch('zhang').getAttribute('aria-checked')).toBe('true');

    await userEvent.click(ssoSwitch('zhang'));
    // jsdom keeps the cancelled dialog (no animation end); the new one is the last.
    dialog = (await screen.findAllByRole('dialog')).at(-1)!;
    await userEvent.click(within(dialog).getByRole('button', { name: '确认关闭' }));
    await waitFor(() => expect(puts().map((c) => c.body)).toEqual([{ enabled: false }]));
    await waitFor(() => expect(ssoSwitch('zhang').getAttribute('aria-checked')).toBe('false'));
  });
});
