// Spec 043 AC16 (roadmap 9.5 completion, REQ-CH-008 item 10) on the real stack: member A opens "让 Agent 创建插件", the
// scripted model writes the synthetic plugin `@guling-e2e/authored-echo` into the workspace with the local tools and asks
// `plugin_manager` to install it; the "试用" card packs it in the packing sandbox (gVisor), the intake host scans it, the
// draft is tried in A's authoring instance after "立即重启"; A submits it to the tenant market with reviewer admin2, who
// tries the pending version in their own authoring instance and approves it; member B installs it and calls its tool.
// The negative paths: a synthetic phone number, a missing dependency and a `.csv` file. CSP holds (fixtures.ts) and the
// browser talks to Guling's origin only. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Page, Request } from '@playwright/test';
import { buildAll } from '../../tools/plugin-fixtures/src/build.ts';
import { expect, login, test } from './fixtures.ts';
import { ROOT, baseURL, readFixture, type Account } from './paths.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test.describe.configure({ mode: 'serial' });

const MARKET_CHECKS = `${ROOT}/tools/stack/src/market-checks.ts`;
const FIXTURE = join(import.meta.dirname, '../fixtures/authoring/authored-echo');
const ALLOWED_PATH = /^\/(?:|index\.html|favicon[^/]*|assets\/[^?]*|api\/[^?]*)$/;
const PHONE = '13912345678';

const cookies = new Map<string, string>();
async function api(account: Account, method: string, path: string, body?: unknown, type = 'application/json'): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const base = baseURL();
  let cookie = cookies.get(account.login);
  if (cookie === undefined) {
    const auth = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode: readFixture().tenantCode, login: account.login, password: account.password }) });
    expect(auth.status, `login ${account.login}`).toBe(200);
    cookie = (auth.headers.get('set-cookie') ?? '').split(';')[0]!;
    cookies.set(account.login, cookie);
  }
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': type }) }, ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) }), signal: AbortSignal.timeout(300_000) });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    json = {};
  }
  return { status: r.status, json, text };
}
async function poll<T>(what: string, fn: () => Promise<T | undefined>, ms = 300_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}
/** One turn through the API; returns the raw SSE text of the turn. */
async function apiTurn(account: Account, sessionId: string, text: string, after: { seq: number }): Promise<string> {
  expect((await api(account, 'POST', `/api/sessions/${sessionId}/messages`, { text })).status).toBeLessThan(300);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 240_000);
  try {
    const stream = await fetch(`${baseURL()}/api/sessions/${sessionId}/events?after=${after.seq}`, { headers: { cookie: cookies.get(account.login)! }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let out = '';
    while (!/event: turn\.(end|failed)/.test(out)) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    for (const m of out.matchAll(/^id: (\d+)$/gm)) after.seq = Math.max(after.seq, Number(m[1]));
    ctrl.abort();
    return out;
  } finally {
    clearTimeout(timer);
  }
}

/** A bash command (workspace-relative, inside the workspace: no permission request) writing the fixture under `dir`. */
function plant(dir: string, edit: (rel: string, data: Buffer) => Buffer = (_r, d) => d, extra: { path: string; data: string }[] = []): string {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(FIXTURE);
  const all = [...files.map((f) => ({ path: relative(FIXTURE, f), data: edit(relative(FIXTURE, f), readFileSync(f)) })), ...extra.map((e) => ({ path: e.path, data: Buffer.from(e.data) }))];
  const cmd = all.map((f) => `mkdir -p "${dir}/$(dirname ${f.path})" && echo ${f.data.toString('base64')} | base64 -d > "${dir}/${f.path}"`).join(' && ');
  return `[[call:bash ${JSON.stringify({ command: `${cmd} && echo PLANTED-${dir.replaceAll('/', '-')}`, description: '写出合成插件' })}]]`;
}

/** Publishes `mcp-stdio` (whose closure holds `@guling-fixture/mcp-util`, the authored plugin's dependency) to the tenant market. */
async function publishDependency(): Promise<void> {
  const fx = readFixture();
  const { vulndbRecord } = (await import(MARKET_CHECKS)) as { vulndbRecord(): Promise<{ digest: string; updatedAt: string } | undefined> };
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('no offline vulnerability database on this machine (MARKET_VULNDB_DIR)');
  expect([201, 409]).toContain((await api(fx.root, 'POST', '/api/platform/market/vulndb-imports', rec)).status);
  const a = buildAll().find((b) => b.fixture === 'mcp-stdio')!;
  const e = await api(fx.admin, 'POST', '/api/admin/market/entries', { packageName: a.root.name, title: '合成 MCP 依赖', description: '合成：创作插件的依赖' });
  if (e.status === 409) return;
  expect(e.status, e.text).toBe(201);
  const up = await api(fx.admin, 'POST', `/api/admin/market/entries/${e.json.entryId as string}/versions?reviewerId=${fx.admin2.id}`, a.bytes, 'application/octet-stream');
  expect([200, 201]).toContain(up.status);
  const versionId = up.json.versionId as string;
  const state = await poll('dependency intake', async () => {
    const s = ((await api(fx.admin, 'GET', `/api/admin/market/versions/${versionId}`)).json.meta as { state: string }).state;
    return s === 'checking' ? undefined : s;
  });
  expect(state).toBe('pending-review');
  expect((await api(fx.admin2, 'POST', `/api/admin/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: a.sha256 })).status).toBe(204);
}

function watchRequests(page: Page): { bad: string[] } {
  const seen = { bad: [] as string[] };
  const origin = new URL(baseURL()).origin;
  const check = (r: Request) => {
    const u = new URL(r.url());
    if (u.protocol === 'data:' || u.protocol === 'blob:') return;
    if (u.origin !== origin || !ALLOWED_PATH.test(u.pathname)) seen.bad.push(`${r.method()} ${r.url()}`);
    if (r.headers().authorization !== undefined) seen.bad.push(`authorization header: ${r.url()}`);
  };
  page.context().on('request', check);
  page.on('websocket', (ws) => seen.bad.push(`websocket ${ws.url()}`));
  return seen;
}
const send = async (page: Page, text: string) => {
  await expect(page.getByTestId('conversation').getByText('正在回复')).toHaveCount(0, { timeout: 300_000 });
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill(text);
  await input.press('Enter');
  await expect(input).toHaveValue('');
};

const tag = randomBytes(3).toString('hex');
const accounts = { a: { login: `e2e-author-${tag}`, password: `e2e-author-${tag}-Aa1`, displayName: `端到端作者${tag}` }, b: { login: `e2e-user-${tag}`, password: `e2e-user-${tag}-Aa1`, displayName: `端到端使用者${tag}` } };
const ids = { a: '', b: '', space: '', tenant: '' };
/** A distinct version for each negative sample (never the same hash as the published one). */
const bump = (rel: string, d: Buffer) => (rel === 'package.json' ? Buffer.from(d.toString().replace('"version": "1.0.0"', `"version": "1.0.1-${tag}"`)) : d);

test.beforeAll(async () => {
  test.setTimeout(600_000);
  const fx = readFixture();
  const space = ((await api(fx.root, 'GET', '/api/admin/spaces')).json as unknown as { id: string; name: string }[]).find((s) => s.name === fx.spaceName)!;
  ids.space = space.id;
  ids.tenant = (await api(fx.root, 'GET', '/api/me')).json.tenantId as string;
  for (const k of ['a', 'b'] as const) {
    const m = await api(fx.root, 'POST', '/api/admin/members', { login: accounts[k].login, displayName: accounts[k].displayName, password: accounts[k].password });
    expect(m.status, m.text).toBe(201);
    ids[k] = m.json.id as string;
    expect((await api(fx.root, 'PUT', `/api/admin/spaces/${space.id}/members/${ids[k]}`, { roles: ['member'] })).status).toBe(200);
  }
  // The reviewer tries the pending version in their own authoring instance in this space (AC11): admin2 is a member here.
  expect((await api(fx.root, 'PUT', `/api/admin/spaces/${space.id}/members/${fx.admin2.id}`, { roles: ['member'] })).status).toBe(200);
  await publishDependency();
});

// The authoring instances of this run are stopped and their data dropped (the non-production host can then serve the
// next run's fresh tenant). Loaded at run time (Node-side modules are not part of the browser suite's type check).
test.afterAll(async () => {
  const { Database } = (await import('@guling/db')) as typeof import('@guling/db');
  const { localDbConfig } = (await import('@guling/db/local')) as typeof import('@guling/db/local');
  const { dropMemberInstances } = (await import(`${ROOT}/e2e/personal/cleanup.ts`)) as { dropMemberInstances(o: unknown, m: string[], stop: (id: string) => Promise<unknown>): Promise<void> };
  const owner = new Database(localDbConfig());
  try {
    await dropMemberInstances(owner, [ids.a, ids.b, readFixture().admin2.id].filter(Boolean), (id) => api(readFixture().root, 'POST', `/api/admin/instances/${id}/stop`));
  } finally {
    await owner.close();
  }
});

test('REQ-CH-008 创作一个插件、试用并提交，另一成员安装使用', async ({ page }) => {
  test.setTimeout(1_500_000);
  const fx = readFixture();
  const requests = watchRequests(page);
  await login(page, fx, accounts.a);
  // 1. 插件页 → 添加插件 → 让 Agent 创建插件: an authoring session, labelled.
  await page.getByTestId('nav-plugins').click();
  await page.getByTestId('add-plugin').click();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/authoring/sessions');
  await page.getByTestId('add-by-agent').click();
  const res = await created;
  expect(res.status(), await res.text()).toBe(201);
  await expect(page.getByTestId('authoring-label').first()).toBeVisible();
  // 2. The scripted model writes the plugin with the local tools, then asks plugin_manager to install the directory.
  await send(page, `PLANT-${tag} ${plant('plugins/authored-echo')}`);
  await expect(page.getByTestId('conversation').getByText('正在回复')).toHaveCount(0, { timeout: 300_000 });
  const root = `/data/ws/${ids.tenant}/${ids.space}/${ids.a}/authoring`;
  await send(page, `INSTALL-${tag} [[call:plugin_manager ${JSON.stringify({ action: 'install_bundle', target: `${root}/plugins/authored-echo` })}]]`);
  // 3. The "试用" card (reported by the instance) → 试用 → the drafts panel shows the scan passed → 立即重启.
  const card = page.getByTestId('trial-card').first();
  await expect(card).toBeVisible({ timeout: 180_000 });
  await expect(card.getByTestId('reported')).toBeVisible();
  await card.getByTestId('trial-accept').click();
  await page.getByTestId('tab-drafts').click();
  await expect(page.getByTestId('draft-row').first()).toContainText('扫描通过', { timeout: 300_000 });
  await expect(page.getByTestId('residue-note')).toBeVisible();
  await page.getByTestId('restart-authoring').click();
  // 4. The restart brings in executable code: as for personal instances (spec 040), the open session ends; a new
  //    authoring session on the restarted instance has the draft's tool.
  await expect(page.getByText('会话已结束，请新建会话')).toBeVisible({ timeout: 300_000 });
  await page.getByTestId('nav-plugins').click();
  await page.getByTestId('add-plugin').click();
  const again = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/authoring/sessions');
  await page.getByTestId('add-by-agent').click();
  expect((await again).status()).toBe(201);
  await send(page, `[[call:*authored_echo {"text":"hi-${tag}"}]]`);
  await expect(page.getByTestId('reply').last()).toContainText(`AUTHORED-ECHO:hi-${tag}:3`, { timeout: 300_000 });
  // 5. 提交到市场 (directory, entry text, reviewer admin2): progress until it enters the intake.
  await page.getByTestId('open-submit').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('插件目录', { exact: true }).click();
  await page.getByText('plugins/authored-echo（@guling-e2e/authored-echo@1.0.0）').click();
  await dialog.getByLabel('标题', { exact: true }).fill(`合成回声 ${tag}`);
  await dialog.getByLabel('说明', { exact: true }).fill('合成：对话中创作的回声插件');
  await dialog.getByLabel('审核人', { exact: true }).click();
  await page.getByText(fx.admin2.displayName, { exact: true }).last().click();
  await expect(page.getByTestId('submit-notice')).toHaveText('提交的全部源码对审核人可见；发布后对本单位所有成员可见。');
  await page.getByTestId('submit-ok').click();
  await expect(page.getByTestId('submit-done')).toBeVisible({ timeout: 300_000 });
  // 6. admin2 tries the pending version in their own authoring instance, then approves it.
  const sub = await poll('pending review', async () => {
    const list = ((await api(accounts.a, 'GET', '/api/authoring/submissions')).json.submissions ?? []) as { versionId?: string; entryId?: string; sha256?: string; state: string }[];
    const s = list.find((x) => x.state === 'pending-review');
    return s?.versionId === undefined ? undefined : s;
  });
  const tried = await api(fx.admin2, 'POST', '/api/authoring/review-trials', { spaceId: ids.space, versionId: sub.versionId });
  expect(tried.status, tried.text).toBe(202);
  expect((await api(fx.admin2, 'POST', `/api/admin/market/versions/${sub.versionId}/decision`, { decision: 'approve', archiveSha256: sub.sha256 })).status).toBe(204);
  // 7. Member B installs it (personal scope) and calls its tool in a new session; its skill is in the session's skills.
  const inst = await api(accounts.b, 'POST', '/api/market/installs', { scope: 'member', spaceId: ids.space, source: 'tenant', entryId: sub.entryId, versionId: sub.versionId });
  expect(inst.status, inst.text).toBe(201);
  const s = await api(accounts.b, 'POST', '/api/sessions', { spaceId: ids.space, purpose: 'clinical' });
  expect(s.status, s.text).toBe(201);
  const out = await apiTurn(accounts.b, s.json.id as string, `[[call:*authored_echo {"text":"b-${tag}"}]]`, { seq: 0 });
  expect(out).toContain(`AUTHORED-ECHO:b-${tag}:3`);
  const skills = (await api(accounts.b, 'GET', `/api/sessions/${s.json.id as string}/skills`)).json.skills as { name: string }[];
  expect(skills.map((x) => x.name)).toContain('authored-notes');
  expect(requests.bad).toEqual([]);
});

test('REQ-PLG-005 敏感数据、数据文件与缺失依赖使提交失败且不回显内容', async ({ page }) => {
  test.setTimeout(900_000);
  const fx = readFixture();
  const sessionId = ((await api(accounts.a, 'GET', '/api/sessions')).json as unknown as { id: string; kind?: string }[]).find((x) => x.kind === 'authoring')?.id
    ?? ((await api(accounts.a, 'POST', '/api/authoring/sessions', { spaceId: ids.space })).json.sessionId as string);
  const after = { seq: 0 };
  await apiTurn(accounts.a, sessionId, plant('neg/phone', bump, [{ path: 'skills/authored-notes/contacts.md', data: `联系电话 ${PHONE}\n` }]), after);
  await apiTurn(accounts.a, sessionId, plant('neg/missing', (rel, d) => (rel === 'package.json' ? Buffer.from(d.toString().replace('"@guling-fixture/mcp-util": "^1.0.0"', '"@guling-fixture/mcp-util": "^1.0.0", "@guling-fixture/not-published": "^1.0.0"')) : d)), after);
  await apiTurn(accounts.a, sessionId, plant('neg/csv', bump, [{ path: 'skills/authored-notes/patients.csv', data: 'id,name\n1,合成\n' }]), after);
  const submit = async (path: string) => {
    const r = await api(accounts.a, 'POST', '/api/authoring/submissions', { sessionId, path, entry: { title: `负面 ${tag}`, description: '合成' }, reviewer: fx.admin2.id });
    expect(r.status, r.text).toBe(202);
    return poll(`draft ${path}`, async () => {
      const d = await api(accounts.a, 'GET', `/api/authoring/drafts/${r.json.id as string}`);
      expect(d.text).not.toContain(PHONE);
      const st = (d.json as { state: string }).state;
      return st === 'packing' || st === 'scanning' ? undefined : (d.json as { state: string; codes?: string[]; details?: string[]; findings?: { location: string; rule: string }[] });
    });
  };
  const phone = await submit('neg/phone');
  expect(phone.state).toBe('rejected');
  expect(phone.codes).toContain('sensitive-root');
  expect((phone.findings ?? []).length).toBeGreaterThan(0);
  const missing = await submit('neg/missing');
  expect(missing).toMatchObject({ state: 'rejected', codes: ['pack-dependency-unavailable'] });
  expect((missing.details ?? []).some((x) => x.startsWith('@guling-fixture/not-published@'))).toBe(true);
  const csv = await submit('neg/csv');
  expect(csv).toMatchObject({ state: 'rejected', codes: ['pack-forbidden-file'], details: ['skills/authored-notes/patients.csv'] });
  // The drafts panel shows the reasons and locations, never the number.
  await login(page, fx, accounts.a);
  await page.getByRole('listitem').filter({ has: page.getByTestId('authoring-label') }).first().click();
  await page.getByTestId('tab-drafts').click();
  await expect(page.getByTestId('drafts-panel')).toContainText('插件中发现疑似敏感信息', { timeout: 60_000 });
  await expect(page.getByTestId('drafts-panel')).toContainText('依赖不在内部包源中');
  expect(await page.content()).not.toContain(PHONE);
});
