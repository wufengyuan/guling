import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, setUnauthenticatedHandler } from '../src/api/client.ts';

afterEach(() => vi.unstubAllGlobals());
const respond = (status: number, body?: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body === undefined ? null : JSON.stringify(body), { status })));

describe('REQ-CH-001 AC1 接口封装', () => {
  it('same-origin requests with cookies, and the server message on errors', async () => {
    respond(409, { code: 'conflict', message: '待办已被处理' });
    await expect(api.decide('a1', 'reject')).rejects.toMatchObject({ status: 409, message: '待办已被处理' });
    const call = (fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
    expect(call[0]).toBe('/api/approvals/a1/decision');
    expect(call[1]).toMatchObject({ method: 'POST', credentials: 'same-origin', body: JSON.stringify({ action: 'reject' }) });
  });

  it('any 401 calls the logout handler, except where the caller handles it (login, diagnostics)', async () => {
    const onLogout = vi.fn();
    setUnauthenticatedHandler(onLogout);
    respond(401, { code: 'unauthenticated', message: '请先登录' });
    await expect(api.sessions()).rejects.toBeInstanceOf(ApiError);
    expect(onLogout).toHaveBeenCalledTimes(1);
    await expect(api.login('t', 'u', 'p')).rejects.toMatchObject({ status: 401 });
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it('network failures become a readable error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('failed'); }));
    await expect(api.me()).rejects.toMatchObject({ status: 0, message: '网络连接失败，请检查网络后重试' });
  });
});
