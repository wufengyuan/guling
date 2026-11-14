// Spec 016 AC9: Keycloak's own origin on edge. The cookie stripping, the path allowlist, the headers and the
// query-free logs are tested against real nginx (the stock base image of edge, without network) with the working-tree
// edge configuration and an echo server standing in for Keycloak and the server. Skipped where Docker or the image is
// unavailable; the smoke check ssoEdgeCheck runs the same harness on the built edge image. Synthetic values only.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cookieJar, loginFormAction, parseRawResponse, runStubHarness, STUB_CASES, stubProblems } from '../src/sso-checks.ts';

const EDGE_DIR = resolve(import.meta.dirname, '../../../deploy/compose/edge');
const IMAGE = 'nginx:1.29-alpine';
const dockerReady = spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status === 0;

describe('NFR-SEC-002 IdP 独立源：edge 配置（回显桩上游）', () => {
  it.skipIf(!dockerReady)('NFR-SEC-002 strips every Guling cookie, forwards only the allowlist, sets only nosniff and Referrer-Policy, logs no query strings', async () => {
    const run = await runStubHarness(IMAGE, { nginxConf: readFileSync(resolve(EDGE_DIR, 'nginx.conf'), 'utf8'), securityHeaders: readFileSync(resolve(EDGE_DIR, 'security-headers.conf'), 'utf8') });
    expect(run.stdout, run.stderr).toContain('@@log');
    expect(stubProblems(run.stdout)).toEqual([]);
  }, 60_000);
});

const response = (body: string, status = 200, headers = 'X-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n') => `HTTP/1.1 ${status} X\r\n${headers}\r\n${body}`;
const res = (...cookies: string[]) => new Response(null, { headers: cookies.map((c) => ['set-cookie', c] as [string, string]) });

describe('NFR-SEC-002 IdP 独立源：判定逻辑', () => {
  it('NFR-SEC-002 flags a forwarded Guling cookie, an upstream that answered a blocked path and a logged query string', () => {
    const cases = STUB_CASES.map((c) => {
      if (c.name.startsWith('blocked')) return `@@case:${c.name}\n${response(c.name === 'blocked0' ? 'not found' : 'UPSTREAM uri=[/realms/master/]', c.name === 'blocked0' ? 404 : 200)}`;
      if (c.name === 'callback') return `@@case:${c.name}\n${response('SERVER uri=[/x] xff=[127.0.0.1]')}`;
      return `@@case:${c.name}\n${response(`UPSTREAM uri=[/x] host=[localhost:18081] cookie=[guling_session=s1] xff=[]`)}`;
    });
    const problems = stubProblems(`${cases.join('\n')}\n@@log\nGET /api/auth/oidc/demo-hospital/callback?code=STUBCODE`);
    expect(problems).toEqual(expect.arrayContaining(['mixed: 上游收到 Cookie [guling_session=s1]，应为 [KC_RESTART=k1; AUTH_SESSION_ID=a1]', 'many: 上游收到 Cookie [guling_session=s1]', '/realms/master/protocol/openid-connect/auth → 200', '日志含查询串（STUBCODE）']));
  });

  it('parses raw responses with repeated headers', () => {
    const r = parseRawResponse('HTTP/1.1 404 Not Found\r\nX-A: 1\r\nx-a: 2\r\n\r\nbody');
    expect(r).toEqual({ status: 404, headers: { 'x-a': ['1', '2'] }, body: 'body' });
  });

  it('keeps cookies per host name and path, and honours deletions', () => {
    const jar = cookieJar();
    jar.store('http://127.0.0.1:18080/api/auth/oidc/demo-hospital/start', res('guling_oidc=abc; Path=/api/auth/oidc/demo-hospital/callback; HttpOnly; SameSite=Lax'));
    jar.store('http://localhost:18081/realms/guling-demo/protocol/openid-connect/auth', res('AUTH_SESSION_ID=k1; Path=/realms/guling-demo/', 'KC_RESTART=r1; Path=/realms/guling-demo/'));
    expect(jar.header('http://127.0.0.1:18080/api/me')).toBe('');
    expect(jar.header('http://127.0.0.1:18080/api/auth/oidc/demo-hospital/callback?code=x')).toBe('guling_oidc=abc');
    expect(jar.header('http://localhost:18081/realms/guling-demo/login-actions/authenticate')).toBe('AUTH_SESSION_ID=k1; KC_RESTART=r1');
    jar.store('http://localhost:18081/realms/guling-demo/login-actions/authenticate', res('KC_RESTART=; Max-Age=0; Path=/realms/guling-demo/'));
    expect(jar.header('http://localhost:18081/realms/guling-demo/x')).toBe('AUTH_SESSION_ID=k1');
  });

  it("finds the login form's action and unescapes it", () => {
    const html = '<form id="kc-form-login" class="x" onsubmit="login.disabled = true; return true;" action="http://localhost:18081/realms/guling-demo/login-actions/authenticate?session_code=a&amp;execution=b&amp;client_id=guling" method="post">';
    expect(loginFormAction(html)).toBe('http://localhost:18081/realms/guling-demo/login-actions/authenticate?session_code=a&execution=b&client_id=guling');
    expect(loginFormAction('<form id="other" action="/x">')).toBeUndefined();
  });
});
