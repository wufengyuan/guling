import { describe, expect, it } from 'vitest';
import { Writable } from 'node:stream';
import { buildApp } from '../src/app.ts';
import { stubDeps } from './stubs.ts';

describe('NFR-SEC-002 日志脱敏（规格 002 AC7b）', () => {
  it('never logs passwords, cookies, session tokens or credential headers', async () => {
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _e, cb) => (lines.push(chunk.toString()), cb()) });
    const app = await buildApp(stubDeps(), { cookieSecure: true, logLevel: 'trace', logStream: stream });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.find((c) => c.name === 'guling_session')!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', secure: true, path: '/' });
    await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: `guling_session=${cookie.value}`, 'x-guling-session': 'gls_LEAKED_CREDENTIAL_VALUE_1234567890abcdefghij', authorization: 'Bearer leaked' } });
    // Query strings never reach the request log, whatever the path (review L3: proxies may normalise `//`).
    await app.inject({ method: 'GET', url: '/api//auth/oidc/demo/callback?code=LEAKED_CODE_VALUE&state=LEAKED_STATE' });
    await app.inject({ method: 'GET', url: '/api/me?token=LEAKED_QUERY_TOKEN' });
    await app.close();
    const log = lines.join('');
    expect(log.length).toBeGreaterThan(0);
    expect(log).toContain('"url":"/api/me"');
    for (const secret of ['secret-password-1', cookie.value, 'gls_LEAKED', 'Bearer leaked', 'LEAKED_CODE_VALUE', 'LEAKED_STATE', 'LEAKED_QUERY_TOKEN']) expect(log, secret).not.toContain(secret);
  });
});
