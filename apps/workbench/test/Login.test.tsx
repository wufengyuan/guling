import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { FakeEventSource, me, mockApi, renderWith } from './helpers.tsx';
import { render } from '@testing-library/react';

afterEach(() => vi.unstubAllGlobals());

async function fillLogin() {
  await userEvent.type(await screen.findByLabelText('租户代码'), 'demo-hospital');
  await userEvent.type(screen.getByLabelText('账号'), 'dr');
  await userEvent.type(screen.getByLabelText('密码'), 'secret-password');
  await userEvent.click(screen.getByRole('button', { name: /^登\s*录$/ }));
}

describe('REQ-CH-001 AC1 登录与登出', () => {
  it('logs in and enters the workbench; the cookie is never touched by the page', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    let loggedIn = false;
    const calls = mockApi({
      'GET /api/me': () => (loggedIn ? { body: me } : { status: 401, body: { code: 'unauthenticated', message: '请先登录' } }),
      'POST /api/auth/login': () => {
        loggedIn = true;
        return { body: me };
      },
      'GET /api/sessions': { body: [] },
      'GET /api/approvals?status=pending': { body: [] },
      'POST /api/auth/logout': { status: 204 },
    });
    const cookie = vi.spyOn(document, 'cookie', 'get');
    render(<App />);
    await fillLogin();
    expect(await screen.findByText('李医生')).toBeTruthy();
    expect(calls.find((c) => c.key === 'POST /api/auth/login')?.body).toEqual({ tenantCode: 'demo-hospital', login: 'dr', password: 'secret-password' });
    expect(cookie).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('user-menu'));
    await userEvent.click(await screen.findByText('退出登录'));
    await waitFor(() => expect(screen.getByLabelText('租户代码')).toBeTruthy());
    expect(calls.some((c) => c.key === 'POST /api/auth/logout')).toBe(true);
  });

  it('shows the server error on a failed login', async () => {
    mockApi({
      'GET /api/me': { status: 401, body: { code: 'unauthenticated', message: '请先登录' } },
      'POST /api/auth/login': { status: 401, body: { code: 'unauthenticated', message: '租户代码、账号或密码错误' } },
    });
    render(<App />);
    await fillLogin();
    expect(await screen.findByText('租户代码、账号或密码错误')).toBeTruthy();
  });

  it('returns to the login page when any request answers 401', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({ 'GET /api/me': { body: me }, 'GET /api/sessions': { status: 401, body: { code: 'unauthenticated', message: '请先登录' } }, 'GET /api/approvals?status=pending': { body: [] } });
    renderWith(<App />);
    await waitFor(() => expect(screen.getByLabelText('租户代码')).toBeTruthy());
  });
});

describe('REQ-TEN-003 规格 016 单位账号登录入口', () => {
  const unauthenticated = { 'GET /api/me': { status: 401, body: { code: 'unauthenticated', message: '请先登录' } } };
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('navigates (no form submit) to the start URL with the tenant code encoded', async () => {
    const calls = mockApi(unauthenticated);
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, search: '', pathname: '/', assign });
    render(<App />);
    await userEvent.type(await screen.findByLabelText('租户代码'), ' 演示/医院?a ');
    await userEvent.click(screen.getByRole('button', { name: '单位账号登录' }));
    expect(assign).toHaveBeenCalledWith(`/api/auth/oidc/${encodeURIComponent('演示/医院?a')}/start`);
    expect(calls.some((c) => c.key === 'POST /api/auth/login')).toBe(false);
  });

  it('asks for the tenant code first', async () => {
    mockApi(unauthenticated);
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, search: '', pathname: '/', assign });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: '单位账号登录' }));
    expect(await screen.findByText('请输入租户代码')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('租户代码'), '   ');
    await userEvent.click(screen.getByRole('button', { name: '单位账号登录' }));
    expect(await screen.findByText('请输入租户代码')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  it('shows the fixed message for ?error=sso-failed, once', async () => {
    mockApi(unauthenticated);
    window.history.replaceState(null, '', '/login?error=sso-failed');
    render(<App />);
    expect(await screen.findByText('单位账号登录未成功，请联系管理员确认是否已开通')).toBeTruthy();
    expect(window.location.search).toBe('');
  });

  it('ignores any other error code', async () => {
    mockApi(unauthenticated);
    window.history.replaceState(null, '', '/login?error=%3Cb%3Ex%3C%2Fb%3E');
    render(<App />);
    expect(await screen.findByLabelText('租户代码')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
