// Spec 016 AC9 smoke checks: Keycloak's own origin on edge (path allowlist, Guling cookies stripped, no query strings
// in logs) and the SSO login through Keycloak (profile sso). Pure helpers are exported for unit tests.
import { connect } from 'node:net';
import type { Check } from './check-types.ts';
import { docker } from './network-checks.ts';

const PROJECT = 'guling';

// ---------------------------------------------------------------------------------------------------------------
// Raw HTTP: fetch would normalize the very paths the allowlist must refuse ('..', encoded separators).

export interface RawResponse {
  status: number;
  headers: Record<string, string[]>;
  body: string;
}

export function parseRawResponse(raw: string): RawResponse {
  const split = raw.indexOf('\r\n\r\n');
  const head = split < 0 ? raw : raw.slice(0, split);
  const body = split < 0 ? '' : raw.slice(split + 4);
  const [statusLine = '', ...lines] = head.split('\r\n');
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? 0);
  const headers: Record<string, string[]> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    (headers[key] ??= []).push(line.slice(colon + 1).trim());
  }
  return { status, headers, body };
}

export function rawHttp(host: string, port: number, request: string, timeoutMs = 5000): Promise<RawResponse> {
  return new Promise((done) => {
    const socket = connect(port, host, () => socket.write(request));
    let buffer = '';
    const finish = () => {
      socket.destroy();
      done(parseRawResponse(buffer));
    };
    socket.setTimeout(timeoutMs, finish);
    socket.on('data', (d) => {
      buffer += d.toString('latin1');
    });
    socket.on('end', finish);
    socket.on('error', finish);
  });
}

export const rawGet = (path: string, host: string, headers: string[] = []) => `GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${headers.map((h) => `${h}\r\n`).join('')}Connection: close\r\n\r\n`;

/** Paths edge must answer with 404 on the IdP origin (spec 016 AC9), including encoded and path-parameter escapes. */
export const SSO_BLOCKED_PATHS = [
  '/realms/master/',
  '/realms/master/protocol/openid-connect/auth',
  '/admin/',
  '/admin/master/console/',
  '/realms/guling-demo/account',
  '/realms/guling-demo/clients-registrations/',
  '/realms/guling-demo/protocol/openid-connect/token',
  '/realms/guling-demo/protocol/openid-connect/auth/device',
  '/realms/guling-demo/.well-known/openid-configuration',
  '/realms/guling-demo/login-actions/..%2f..%2fmaster/',
  '/realms/guling-demo/login-actions/..%2F..%2Fmaster/',
  '/realms/guling-demo/login-actions/..;/..;/master/',
  '/realms/guling-demo/login-actions/../../master/',
  '/resources/a/b/..%2f..%2f..%2frealms/master/',
  '/resources/a/b/%2e%2e/%2e%2e/%2e%2e/admin/',
  '/resources/a/b/..\\..\\..\\admin/',
  '/realms/guling-demo/login-actions/authenticate;jsessionid=x',
];

// ---------------------------------------------------------------------------------------------------------------
// Stub upstream: the edge configuration with Keycloak and the server replaced by an echo server, run in a throwaway
// container without any network. Keycloak cannot be instrumented, so this is how "the IdP never receives a Guling
// cookie" is tested against real nginx rather than by reading the configuration.

interface StubCase {
  name: string;
  port: 80 | 8081;
  request: string;
}

const SSO_HOST = 'localhost:18081';
const AUTH_PATH = '/realms/guling-demo/protocol/openid-connect/auth';

export const STUB_CASES: StubCase[] = [
  { name: 'mixed', port: 8081, request: rawGet('/resources/x.css', SSO_HOST, ['Cookie: KC_RESTART=k1; guling_session=s1; AUTH_SESSION_ID=a1; guling_oidc=o1; __Secure-guling_oidc=o2']) },
  { name: 'only', port: 8081, request: rawGet('/resources/x.css', SSO_HOST, ['Cookie: guling_session=s1']) },
  { name: 'last', port: 8081, request: rawGet('/resources/x.css', SSO_HOST, ['Cookie: KEEP=1;guling_session=s1']) },
  { name: 'many', port: 8081, request: rawGet('/resources/x.css', SSO_HOST, ['Cookie: guling_session=1; guling_session=2; KEEP=1; guling_oidc=3; GULING_SESSION=4; __Host-guling_session=5; guling_oidc=6']) },
  { name: 'split', port: 8081, request: rawGet('/resources/x.css', SSO_HOST, ['Cookie: KEEP=1', 'Cookie: guling_session=s1', 'Cookie: AUTH_SESSION_ID=a1']) },
  { name: 'plain', port: 8081, request: rawGet('/resources/x.css', SSO_HOST, ['Cookie: KC_RESTART=k1; AUTH_SESSION_ID=a1', 'X-Forwarded-For: 198.51.100.7']) },
  { name: 'auth', port: 8081, request: rawGet(`${AUTH_PATH}?state=STUBSTATE&redirect_uri=http%3A%2F%2F127.0.0.1%3A18080%2Fapi%2Fauth%2Foidc%2Fdemo-hospital%2Fcallback`, SSO_HOST) },
  { name: 'actions', port: 8081, request: rawGet('/realms/guling-demo/login-actions/authenticate?session_code=STUBSESSION', SSO_HOST) },
  { name: 'callback', port: 80, request: rawGet('/api/auth/oidc/demo-hospital/callback?code=STUBCODE&state=STUBSTATE2', '127.0.0.1:18080') },
  ...SSO_BLOCKED_PATHS.map((path, i) => ({ name: `blocked${i}`, port: 8081 as const, request: rawGet(path, SSO_HOST) })),
];

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/**
 * Shell script for an nginx image (busybox): installs the edge config (given, or the image's own), points its two
 * upstreams at local echo servers, sends every case and prints the responses, then the access and error logs.
 */
export function stubHarnessScript(config?: { nginxConf: string; securityHeaders: string }): string {
  const install = config
    ? `mkdir -p /etc/nginx/snippets && echo ${b64(config.securityHeaders)} | base64 -d > /etc/nginx/snippets/security-headers.conf && echo ${b64(config.nginxConf)} | base64 -d > /tmp/edge.conf`
    : 'cp /etc/nginx/conf.d/default.conf /tmp/edge.conf';
  const stub = [
    'server { listen 127.0.0.1:18999; access_log off; location / { default_type text/plain; add_header X-Content-Type-Options upstream-nosniff; add_header Referrer-Policy upstream-rp;',
    ' return 200 "UPSTREAM uri=[$request_uri] host=[$http_host] cookie=[$http_cookie] xff=[$http_x_forwarded_for]\\n"; } }',
    'server { listen 127.0.0.1:18998; access_log off; location / { default_type text/plain; return 200 "SERVER uri=[$request_uri] xff=[$http_x_forwarded_for]\\n"; } }',
  ].join('');
  // busybox nc stops reading once its input ends: keep the input open for a second. All cases run in parallel.
  const send = STUB_CASES.map((c, i) => `{ echo ${b64(c.request)} | base64 -d; sleep 1; } | nc -w 3 127.0.0.1 ${c.port} > /tmp/case${i} 2>&1 &`).join('\n');
  const print = STUB_CASES.map((c, i) => `echo "@@case:${c.name}"; cat /tmp/case${i}; echo`).join('; ');
  return [
    'set -e',
    install,
    "sed -e 's#http://172\\.30\\.40\\.10:8080#http://127.0.0.1:18999#g' -e 's#http://server:8080#http://127.0.0.1:18998#g' /tmp/edge.conf > /etc/nginx/conf.d/default.conf",
    `echo ${b64(stub)} | base64 -d > /etc/nginx/conf.d/stub.conf`,
    'rm -f /var/log/nginx/access.log /var/log/nginx/error.log && touch /var/log/nginx/access.log /var/log/nginx/error.log',
    'nginx',
    'sleep 0.3',
    'set +e',
    send,
    'wait',
    print,
    'echo "@@log"; cat /var/log/nginx/access.log /var/log/nginx/error.log',
  ].join('\n');
}

export function splitStubOutput(out: string): { cases: Map<string, RawResponse>; log: string } {
  const [before, log = ''] = out.split('@@log');
  const cases = new Map<string, RawResponse>();
  for (const part of (before ?? '').split('@@case:').slice(1)) {
    const nl = part.indexOf('\n');
    cases.set(part.slice(0, nl).trim(), parseRawResponse(part.slice(nl + 1)));
  }
  return { cases, log };
}

const upstreamCookie = (r: RawResponse | undefined) => /cookie=\[([^\]]*)\]/.exec(r?.body ?? '')?.[1];

/** Everything wrong with the stub run; empty when the allowlist, cookie stripping, headers and logs all hold. */
export function stubProblems(out: string): string[] {
  const { cases, log } = splitStubOutput(out);
  const problems: string[] = [];
  if (cases.size !== STUB_CASES.length) problems.push(`只得到 ${cases.size}/${STUB_CASES.length} 个响应`);
  const upstream = (name: string) => {
    const r = cases.get(name);
    if (r?.status !== 200 || !r.body.startsWith('UPSTREAM')) problems.push(`${name}: 未到达上游（${r?.status ?? '无响应'}）`);
    return r;
  };
  const expectCookie = (name: string, want: string) => {
    const got = upstreamCookie(upstream(name));
    if (got !== want) problems.push(`${name}: 上游收到 Cookie [${got ?? '?'}]，应为 [${want}]`);
  };
  expectCookie('mixed', 'KC_RESTART=k1; AUTH_SESSION_ID=a1');
  expectCookie('only', '');
  expectCookie('last', 'KEEP=1');
  expectCookie('split', 'KEEP=1; AUTH_SESSION_ID=a1');
  expectCookie('plain', 'KC_RESTART=k1; AUTH_SESSION_ID=a1');
  // Fail closed: more occurrences than the map passes remove → no cookie at all, never a Guling one.
  const many = upstreamCookie(upstream('many'));
  if (many === undefined || /guling/i.test(many)) problems.push(`many: 上游收到 Cookie [${many ?? '?'}]`);
  const plain = cases.get('plain');
  if (!/xff=\[\]/.test(plain?.body ?? '')) problems.push('plain: 转发了客户端的 X-Forwarded-For');
  if (!/host=\[localhost:18081\]/.test(plain?.body ?? '')) problems.push('plain: Host 未原样转发');
  // Only nosniff and Referrer-Policy (edge's own, replacing the upstream's); no Guling CSP or X-Frame-Options.
  for (const name of ['plain', 'blocked0']) {
    const h = cases.get(name)?.headers ?? {};
    if (JSON.stringify(h['x-content-type-options']) !== '["nosniff"]') problems.push(`${name}: X-Content-Type-Options=${JSON.stringify(h['x-content-type-options'])}`);
    if (JSON.stringify(h['referrer-policy']) !== '["no-referrer"]') problems.push(`${name}: Referrer-Policy=${JSON.stringify(h['referrer-policy'])}`);
    if (h['content-security-policy'] !== undefined || h['x-frame-options'] !== undefined) problems.push(`${name}: 带有古灵的 CSP 或 X-Frame-Options`);
  }
  const auth = upstream('auth');
  if (!(auth?.body ?? '').includes(`uri=[${AUTH_PATH}?state=STUBSTATE&redirect_uri=http%3A%2F%2F127.0.0.1`)) problems.push('auth: 请求 URI 未原样转发');
  upstream('actions');
  const callback = cases.get('callback');
  if (callback?.status !== 200 || !callback.body.startsWith('SERVER') || !/xff=\[127\.0\.0\.1\]/.test(callback.body)) problems.push(`callback: ${callback?.status ?? '无响应'} ${callback?.body.trim() ?? ''}`);
  SSO_BLOCKED_PATHS.forEach((path, i) => {
    const r = cases.get(`blocked${i}`);
    if (r?.status !== 404 || r.body.includes('UPSTREAM')) problems.push(`${path} → ${r?.status ?? '无响应'}`);
  });
  for (const secret of ['STUBCODE', 'STUBSTATE', 'STUBSESSION']) if (log.includes(secret)) problems.push(`日志含查询串（${secret}）`);
  if (!log.includes('/api/auth/oidc/demo-hospital/callback') || !log.includes(AUTH_PATH)) problems.push('访问日志缺少请求行');
  return problems;
}

/** Runs the stub harness in a throwaway container (no network) of the given nginx image. */
export async function runStubHarness(image: string, config?: { nginxConf: string; securityHeaders: string }): Promise<{ code: number; stdout: string; stderr: string }> {
  return docker(['run', '--rm', '--network', 'none', '--label', `com.docker.compose.project=${PROJECT}-probe`, '--entrypoint', 'sh', image, '-c', stubHarnessScript(config)]);
}

export const ssoEdgeCheck: Check = async (env) => {
  const name = 'NFR-SEC-002 IdP 独立源：白名单之外 404（含编码与路径参数变体）、转发前去掉古灵 Cookie、日志无查询串（回显桩上游）';
  try {
    const port = Number(env.SSO_PORT ?? '18081');
    const host = `localhost:${port}`;
    const problems: string[] = [];
    for (const path of SSO_BLOCKED_PATHS) {
      const r = await rawHttp('127.0.0.1', port, rawGet(path, host));
      if (r.status !== 404) problems.push(`${path} → ${r.status}`);
    }
    // The browser-facing name: resolved by the client (127.0.0.1, or ::1 first with fallback; only 127.0.0.1 is published).
    const named = await fetch(`http://${host}/realms/master/`, { signal: AbortSignal.timeout(5000) }).then((r) => r.status, () => 0);
    if (named !== 404) problems.push(`http://${host}/realms/master/ → ${named || '不可达'}`);
    const stub = await runStubHarness(`${PROJECT}-edge:dev`);
    if (stub.code !== 0 && !stub.stdout.includes('@@log')) problems.push(`桩测试未运行（exit ${stub.code}）：${stub.stderr.slice(0, 200)}`);
    else problems.push(...stubProblems(stub.stdout));
    return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : `${SSO_BLOCKED_PATHS.length} 个路径 404（含经 localhost 访问），桩上游 ${STUB_CASES.length} 例通过` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

// ---------------------------------------------------------------------------------------------------------------
// SSO login through Keycloak (profile sso): a cookie jar and manual redirects, as a browser would.

interface StoredCookie {
  value: string;
  path: string;
}

export interface CookieJar {
  store(url: string, res: Response): void;
  header(url: string): string;
}

/** Minimal browser jar: keyed by host name (cookies ignore ports), honours Path, Max-Age and Expires deletions. */
export function cookieJar(): CookieJar {
  const byHost = new Map<string, Map<string, StoredCookie>>();
  return {
    store(url, res) {
      const u = new URL(url);
      const jar = byHost.get(u.hostname) ?? new Map<string, StoredCookie>();
      byHost.set(u.hostname, jar);
      for (const line of res.headers.getSetCookie()) {
        const [pair = '', ...attrs] = line.split(';');
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        const key = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        const attr = (n: string) => attrs.map((a) => a.trim()).find((a) => a.toLowerCase().startsWith(`${n}=`))?.slice(n.length + 1);
        const maxAge = attr('max-age');
        const expires = attr('expires');
        const gone = (maxAge !== undefined && Number(maxAge) <= 0) || (expires !== undefined && Date.parse(expires) < Date.now());
        if (gone) jar.delete(key);
        else jar.set(key, { value, path: attr('path') ?? '/' });
      }
    },
    header(url) {
      const u = new URL(url);
      return [...(byHost.get(u.hostname) ?? new Map<string, StoredCookie>()).entries()]
        .filter(([, c]) => u.pathname.startsWith(c.path))
        .map(([k, c]) => `${k}=${c.value}`)
        .join('; ');
    },
  };
}

/** The action URL of Keycloak's login form (HTML-escaped in the page). */
export function loginFormAction(html: string): string | undefined {
  const tag = /<form\b[^>]*\bid="kc-form-login"[^>]*>/.exec(html)?.[0];
  const action = tag === undefined ? undefined : /\baction="([^"]+)"/.exec(tag)?.[1];
  return action?.replace(/&amp;/g, '&');
}

export interface SsoLoginTrace {
  /** Where the callback sent the browser (path and query on the workbench origin). */
  final: string;
  jar: CookieJar;
  /** Authorization code and state seen on the callback URL: neither may appear in any log. */
  secrets: string[];
}

/** start → Keycloak form → credentials → callback, following redirects by hand. Throws on any unexpected step. */
export async function ssoLogin(env: Record<string, string>, username: string, password: string): Promise<SsoLoginTrace> {
  const edge = `http://127.0.0.1:${env.EDGE_PORT}`;
  const idp = `http://localhost:${env.SSO_PORT ?? '18081'}`;
  const jar = cookieJar();
  const go = async (url: string, init: RequestInit = {}) => {
    const res = await fetch(url, { ...init, redirect: 'manual', headers: { ...(init.headers as Record<string, string>), cookie: jar.header(url) }, signal: AbortSignal.timeout(15000) });
    jar.store(url, res);
    return res;
  };
  const tenant = encodeURIComponent(env.DEMO_TENANT_CODE ?? 'demo-hospital');
  const start = await go(`${edge}/api/auth/oidc/${tenant}/start`);
  let url = start.headers.get('location') ?? '';
  if (start.status !== 302 || !url.startsWith(`${idp}/realms/guling-demo/protocol/openid-connect/auth?`)) throw new Error(`start → ${start.status} ${url.slice(0, 80)}`);
  let page = await go(url);
  for (let hops = 0; page.status >= 300 && page.status < 400 && hops < 5; hops++) {
    url = new URL(page.headers.get('location') ?? '', url).href;
    page = await go(url);
  }
  const html = await page.text();
  const action = loginFormAction(html);
  if (page.status !== 200 || action === undefined) throw new Error(`Keycloak 登录页 → ${page.status}，无登录表单`);
  const submitted = await go(action, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username, password, credentialId: '' }).toString() });
  const callback = submitted.headers.get('location') ?? '';
  if (submitted.status !== 302 || !callback.startsWith(`${edge}/api/auth/oidc/${tenant}/callback?`)) throw new Error(`提交凭据 → ${submitted.status} ${callback.slice(0, 80)}`);
  const query = new URL(callback).searchParams;
  const secrets = [query.get('code'), query.get('state')].filter((v): v is string => v !== null && v.length >= 8);
  const back = await go(callback);
  const final = back.headers.get('location') ?? '';
  if (back.status !== 302) throw new Error(`回调 → ${back.status}`);
  return { final: final.startsWith(edge) ? final.slice(edge.length) : final, jar, secrets };
}

/** The keycloak service of this project is running (profile sso enabled). */
export async function keycloakRunning(): Promise<boolean> {
  const r = await docker(['ps', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', 'label=com.docker.compose.service=keycloak', '--filter', 'status=running', '--format', '{{.Names}}']);
  return r.code === 0 && r.stdout.trim() !== '';
}
