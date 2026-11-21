// Spec 045 shared helpers of the console end-to-end suites (admin-console, multiuser-demo): API calls with a session per
// account, polling, fixture archives, the vulnerability database record and the registry records the exemption and build
// approval need, and the request allowlist (spec 042 AC2). Synthetic data only; assertions use rule names and locations,
// never matched text.
import type { Page, Request } from '@playwright/test';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildAll, buildArchive, packDir } from '../../tools/plugin-fixtures/src/build.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { expect } from './fixtures.ts';
import { ROOT, baseURL, readFixture, type Account } from './paths.ts';

const MARKET_CHECKS = `${ROOT}/tools/stack/src/market-checks.ts`;
const ALLOWED_PATH = /^\/(?:|index\.html|favicon[^/]*|assets\/[^?]*|api\/[^?]*)$/;
const cookies = new Map<string, string>();

/**
 * The edge closes idle keep-alive connections; a request on such a reused socket fails with "other side closed" before any
 * response. Login and reads are retried once on that failure (never other writes).
 */
async function fetchOnceMore(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (!String((error as { cause?: unknown }).cause ?? error).includes('other side closed')) throw error;
    return fetch(url, init);
  }
}

export async function api(account: Account, method: string, path: string, body?: unknown, o: { type?: string; tenantCode?: string } = {}): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const base = baseURL();
  const key = `${o.tenantCode ?? ''}/${account.login}`;
  let cookie = cookies.get(key);
  if (cookie === undefined) {
    const auth = await fetchOnceMore(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode: o.tenantCode ?? readFixture().tenantCode, login: account.login, password: account.password }) });
    expect(auth.status, `login ${account.login}`).toBe(200);
    cookie = (auth.headers.get('set-cookie') ?? '').split(';')[0]!;
    cookies.set(key, cookie);
  }
  const type = o.type ?? 'application/json';
  const r = await (method === 'GET' ? fetchOnceMore : fetch)(`${base}${path}`, { method, headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': type }) }, ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) }), signal: AbortSignal.timeout(300_000) });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    json = {};
  }
  return { status: r.status, json, text };
}

export async function poll<T>(what: string, fn: () => Promise<T | undefined>, ms = 300_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export function fixture(name: string): { bytes: Buffer; sha256: string; name: string; packages: { name: string; version: string; integrity: string }[] } {
  const b = buildAll().find((x) => x.fixture === name);
  if (b === undefined) throw new Error(`no fixture ${name}`);
  return { bytes: b.bytes, sha256: b.sha256, name: b.root.name, packages: b.packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity })) };
}

export type RunFixture = ReturnType<typeof fixture> & { version: string; depName: string; depVersion: string; scripted: boolean };

/**
 * Spec 045 (docs review D2 item 2): a fixture repacked with this run's versions — the root and its single dependency get a
 * per-run version (the root depends on that exact version), so the dependency's triple is new on every run and the
 * exemption / build-approval branches always run. Scratch under the repo's `.tmp/e2e-scratch/` (git-ignored), removed after.
 */
export function runFixture(name: string, depDir: string, o: { depVersion?: string } = {}): RunFixture {
  const version = `1.0.${Date.now() % 1_000_000_000}${Math.floor(Math.random() * 10)}`;
  const depVersion = o.depVersion ?? version;
  const dir = join(ROOT, '.tmp', 'e2e-scratch', `${name}-${version}`);
  mkdirSync(dir, { recursive: true });
  try {
    cpSync(join(ROOT, 'e2e/fixtures/dsh-plugins', name), join(dir, 'root'), { recursive: true });
    cpSync(join(ROOT, 'e2e/fixtures/dsh-plugins/_deps', depDir), join(dir, 'dep'), { recursive: true });
    const dpj = JSON.parse(readFileSync(join(dir, 'dep', 'package.json'), 'utf8')) as { name: string } & Record<string, unknown>;
    writeFileSync(join(dir, 'dep', 'package.json'), JSON.stringify({ ...dpj, version: depVersion }, null, 2));
    const rpj = JSON.parse(readFileSync(join(dir, 'root', 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'root', 'package.json'), JSON.stringify({ ...rpj, version, dependencies: { [dpj.name]: depVersion } }, null, 2));
    const dep = packDir(join(dir, 'dep'));
    const b = buildArchive(name, packDir(join(dir, 'root')), [dep]);
    return { bytes: b.bytes, sha256: b.sha256, name: b.root.name, packages: b.packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity })), version, depName: dpj.name, depVersion, scripted: b.packages.some((p) => p.hasInstallScript) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The public registry records of a per-run fixture's packages (dependency always; root too when the archive has an install script). */
export async function registerRunFixture(platformAdmin: Account, f: RunFixture, tenantCode?: string): Promise<void> {
  const records = f.packages.filter((_, i) => i > 0 || f.scripted);
  const r = await api(platformAdmin, 'POST', '/api/platform/market/registry-records', { registry: 'https://registry.npmjs.org/', records }, { tenantCode });
  expect(r.status, r.text).toBe(200);
}

/** A fresh vulnerability database record (platform admin) and the registry records of the given fixtures' packages. */
export async function marketPrerequisites(platformAdmin: Account, fixtures: string[], tenantCode?: string): Promise<void> {
  const { vulndbRecord } = (await import(MARKET_CHECKS)) as { vulndbRecord(): Promise<{ digest: string; updatedAt: string } | undefined> };
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('no offline vulnerability database on this machine (MARKET_VULNDB_DIR)');
  expect([201, 409]).toContain((await api(platformAdmin, 'POST', '/api/platform/market/vulndb-imports', rec, { tenantCode })).status);
  // Dependencies always (exemptions need them); the root too when the archive has an install script (build closure).
  const records = fixtures.flatMap((f) => {
    const b = buildAll().find((x) => x.fixture === f)!;
    const scripted = b.packages.some((p) => p.hasInstallScript);
    return b.packages.filter((p, i) => i > 0 || scripted).map((p) => ({ name: p.name, version: p.version, integrity: p.integrity }));
  });
  const r = await api(platformAdmin, 'POST', '/api/platform/market/registry-records', { registry: 'https://registry.npmjs.org/', records }, { tenantCode });
  expect(r.status, r.text).toBe(200);
}

/** Spec 042 AC2: the browser talks to Guling's origin only and never to a DSH web interface. */
export function watchRequests(page: Page): { bad: string[] } {
  const seen = { bad: [] as string[] };
  const origin = new URL(baseURL()).origin;
  const check = (r: Request) => {
    const u = new URL(r.url());
    if (u.protocol === 'data:' || u.protocol === 'blob:') return;
    if (u.origin !== origin || !ALLOWED_PATH.test(u.pathname)) seen.bad.push(`${r.method()} ${r.url()}`);
  };
  page.context().on('request', check);
  page.on('websocket', (ws) => seen.bad.push(`websocket ${ws.url()}`));
  return seen;
}

/** Opens a console route and waits for the console page. */
export async function openConsole(page: Page, route: string): Promise<void> {
  await page.goto(`/#/console/${route}`);
  await expect(page.getByTestId('console-page')).toBeVisible();
}

/** The version a tenant admin just uploaded, once it left `checking`. */
export async function waitIntake(account: Account, versionId: string, source: 'tenant' | 'platform' = 'tenant', tenantCode?: string): Promise<{ state: string; rejectCode: string | null; sha256: string }> {
  const url = source === 'tenant' ? `/api/admin/market/versions/${versionId}` : `/api/platform/market/versions/${versionId}`;
  return poll(`intake ${versionId}`, async () => {
    const m = (await api(account, 'GET', url, undefined, { tenantCode })).json.meta as { state: string; rejectCode: string | null; sha256: string } | undefined;
    return m === undefined || m.state === 'checking' ? undefined : m;
  });
}

/**
 * Spec 045 (review B): the development stack has two personal hosts (p1, p2), each pinned to one tenant while it runs that
 * tenant's instances; a host holding only stopped instances can be recycled for another tenant. Every suite that starts
 * personal or authoring instances stops them in its `afterAll` (data kept), so the next suite — possibly another tenant —
 * finds a host. Only the given tenant's instances are touched, through the tenant administrator's interface.
 */
export async function stopTenantInstances(admin: Account, tenantCode: string): Promise<void> {
  type Row = { id: string; status: string; instanceClass?: string };
  const running = async () => {
    const r = await api(admin, 'GET', '/api/admin/instances', undefined, { tenantCode });
    expect(r.status, r.text).toBe(200);
    return ((r.json.instances ?? []) as Row[]).filter((i) => (i.instanceClass === 'personal' || i.instanceClass === 'authoring') && ['starting', 'ready', 'draining'].includes(i.status));
  };
  for (const i of await running()) {
    const s = await api(admin, 'POST', `/api/admin/instances/${i.id}/stop`, undefined, { tenantCode });
    expect([204, 404, 409], s.text).toContain(s.status);
  }
  await poll('personal instances stopped', async () => ((await running()).length === 0 ? true : undefined), 120_000);
}

/** Stops the browser suite tenant's personal and authoring instances (afterAll of the suites that start them). */
export async function releaseSuiteHosts(): Promise<void> {
  const fx = readFixture();
  await stopTenantInstances(fx.admin, fx.tenantCode);
}

/** Stops the stack demo tenant's personal instances (data plugin suites, demo step 6). */
export async function releaseDemoTenantHosts(): Promise<void> {
  const env = ensureEnv(ENV_PATH);
  await stopTenantInstances({ login: 'admin', password: env.DEMO_ADMIN_PASSWORD ?? '', displayName: '' }, env.DEMO_TENANT_CODE ?? 'demo-hospital');
}
