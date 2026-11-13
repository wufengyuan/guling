import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { stubDeps } from './stubs.ts';

describe('REQ-CH-001 / NFR-SEC-002 浏览器侧防护（规格 006 安全审查 L3、L5）', () => {
  it('API responses are never stored by the browser', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const res = await app.inject({ method: 'GET', url: '/api/me' });
    expect(res.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  it('refuses state-changing API requests from another origin or site, allows same-origin ones', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/api/auth/logout', headers: { host: 'guling.hospital.local', ...headers } });
    expect((await post({ 'sec-fetch-site': 'same-site' })).statusCode).toBe(403);
    expect((await post({ 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await post({ origin: 'https://his.hospital.local' })).statusCode).toBe(403);
    // Same origin: passes the guard (then fails authentication, which is expected without a session).
    expect((await post({ 'sec-fetch-site': 'same-origin', origin: 'https://guling.hospital.local' })).statusCode).toBe(401);
    expect((await post({})).statusCode).toBe(401); // non-browser clients send neither header
    await app.close();
  });
});
