// Spec 042 AC14 / AC2 on the real stack: a member browses the market and installs the synthetic `wb-demo` plugin, calls
// its skill and tool in a new session, disables one row, then uninstalls it. Throughout, the browser only talks to
// Guling's own origin (no DSH web resource, runtime host or token anywhere) and the CSP holds (fixtures.ts).
// The plugin is published to the run's fresh tenant market by two synthetic tenant admins through the API.
import { randomBytes } from 'node:crypto';
import type { Page, Request } from '@playwright/test';
import { buildAll } from '../../tools/plugin-fixtures/src/build.ts';
import { cjk, expect, login, test } from './fixtures.ts';
import { ROOT, baseURL, readFixture, type Account } from './paths.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

// Loaded at run time (its Node-side fetch types are not part of the browser suite's type check).
const MARKET_CHECKS = `${ROOT}/tools/stack/src/market-checks.ts`;

const ALLOWED_PATH = /^\/(?:|index\.html|favicon[^/]*|assets\/[^?]*|api\/[^?]*)$/;

const cookies = new Map<string, string>();
async function api(account: Account, method: string, path: string, body?: unknown, type = 'application/json'): Promise<{ status: number; json: Record<string, unknown> }> {
  const base = baseURL();
  // One login per account (the login limiter counts attempts per address).
  let cookie = cookies.get(account.login);
  if (cookie === undefined) {
    const auth = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode: readFixture().tenantCode, login: account.login, password: account.password }) });
    expect(auth.status, `login ${account.login}`).toBe(200);
    cookie = (auth.headers.get('set-cookie') ?? '').split(';')[0]!;
    cookies.set(account.login, cookie);
  }
  const r = await fetch(`${base}${path}`, { method, headers: { cookie, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': type }) }, ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) }) });
  const text = await r.text();
  return { status: r.status, json: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

/** Publishes `wb-demo` to the run's tenant market (submitter: tenant admin; reviewer: the second tenant admin). */
async function publishWbDemo(): Promise<string> {
  const fx = readFixture();
  const { vulndbRecord } = (await import(MARKET_CHECKS)) as { vulndbRecord(): Promise<{ digest: string; updatedAt: string } | undefined> };
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('no offline vulnerability database on this machine (MARKET_VULNDB_DIR)');
  const v = await api(fx.root, 'POST', '/api/platform/market/vulndb-imports', rec);
  expect([201, 409]).toContain(v.status);
  const a = buildAll().find((b) => b.fixture === 'wb-demo')!;
  const e = await api(fx.admin, 'POST', '/api/admin/market/entries', { packageName: a.root.name, title: '工作台示例插件', description: '合成：一个回显工具与一个 skill' });
  expect(e.status, JSON.stringify(e.json)).toBe(201);
  const up = await api(fx.admin, 'POST', `/api/admin/market/entries/${e.json.entryId as string}/versions?reviewerId=${fx.admin2.id}`, a.bytes, 'application/octet-stream');
  expect([200, 201]).toContain(up.status);
  const versionId = up.json.versionId as string;
  let state = 'checking';
  for (let i = 0; i < 150 && state === 'checking'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    state = ((await api(fx.admin, 'GET', `/api/admin/market/versions/${versionId}`)).json.meta as { state: string }).state;
  }
  expect(state).toBe('pending-review');
  expect((await api(fx.admin2, 'POST', `/api/admin/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: a.sha256 })).status).toBe(204);
  return e.json.entryId as string;
}

function watchRequests(page: Page): { bad: string[] } {
  const seen = { bad: [] as string[] };
  const origin = new URL(baseURL()).origin;
  const check = (r: Request) => {
    const u = new URL(r.url());
    if (u.protocol === 'data:' || u.protocol === 'blob:') return;
    if (u.origin !== origin || !ALLOWED_PATH.test(u.pathname)) seen.bad.push(`${r.method()} ${r.url()}`);
    if (r.headers().authorization !== undefined) seen.bad.push(`authorization header: ${r.url()}`);
    if (/[?&](token|access_token|instance_token)=/i.test(u.search)) seen.bad.push(`token in query: ${r.url()}`);
  };
  page.context().on('request', check);
  page.on('websocket', (ws) => seen.bad.push(`websocket ${ws.url()}`));
  return seen;
}

const newSession = async (page: Page) => {
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/sessions');
  await page.getByRole('dialog').getByRole('button', { name: cjk('创建') }).click();
  expect((await created).status()).toBe(201);
};
const send = async (page: Page, text: string) => {
  // The input sends only between turns (while a turn runs, Enter does not submit).
  await expect(page.getByTestId('conversation').getByText('正在回复')).toHaveCount(0, { timeout: 300_000 });
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill(text);
  await input.press('Enter');
  await expect(input).toHaveValue('');
};
const confirmDialog = async (page: Page) => page.getByRole('dialog').last().getByRole('button', { name: cjk('确认') }).click();
const openInstalled = async (page: Page) => {
  await page.getByTestId('nav-plugins').click();
  await page.getByRole('tab', { name: '已安装' }).click();
};

test('REQ-CH-008 浏览并安装插件、调用工具与 skill、停用一行、卸载', async ({ page, fx }) => {
  test.setTimeout(900_000);
  await publishWbDemo();
  const requests = watchRequests(page);
  await login(page, fx, fx.wbuser);
  const tag = randomBytes(3).toString('hex');

  // 1. Browse "发现", open the entry, install for myself with the impact preview shown first.
  await page.getByTestId('nav-plugins').click();
  await page.getByRole('tab', { name: '发现' }).click();
  await page.getByTestId('market-card').filter({ hasText: '工作台示例插件' }).click();
  await expect(page.getByTestId('detail-readme')).toContainText('工作台示例插件');
  await page.getByTestId('detail-install').click();
  await expect(page.getByTestId('impact')).toBeVisible();
  await page.getByTestId('install-confirm').click();
  await expect(page.getByTestId('install-progress')).toContainText('已记录安装');
  await page.getByRole('dialog').getByRole('button', { name: '返回插件' }).click();

  // 2. A new session on the personal instance with the plugin (no turn runs: the session start applies the install first,
  //    spec 042 2026-11-23): the `/` menu lists its skill and inserts `/wb-notes `.
  await newSession(page);
  const input = page.getByPlaceholder('描述您的问题');
  await expect(page.getByTestId('reply-notice')).toBeVisible({ timeout: 300_000 });
  await input.fill('/');
  await expect(page.getByTestId('skill-option').filter({ hasText: 'wb-notes' })).toBeVisible({ timeout: 120_000 });
  await input.fill('/wb');
  await input.press('Enter');
  await expect(input).toHaveValue('/wb-notes ');
  await input.fill(`/wb-notes 请按说明回答 ${tag}`);
  await input.press('Enter');
  await expect(input).toHaveValue('');
  const skillTurn = page.getByTestId('turn').filter({ hasText: `请按说明回答 ${tag}` });
  await expect(skillTurn.getByTestId('reply')).not.toBeEmpty({ timeout: 300_000 });
  // `/wb-notes` opens the reviewed SKILL.md in the right panel (from the archive, not from events).
  await skillTurn.getByTestId('prompt-skill').click();
  await expect(page.getByTestId('skill-content')).toContainText('工作台示例 skill');
  await expect(page.getByTestId('skill-origin')).toContainText('审核过的插件归档');

  // 3. A model skill load is an "Instructions" card; the plugin's tool shows its source and "由实例报告".
  await send(page, `[[call:skill {"name":"wb-notes"}]] ${tag}-s`);
  await expect(page.getByTestId('instructions-card').last()).toBeVisible({ timeout: 120_000 });
  await send(page, `[[call:wb_echo {"text":"${tag}"}]]`);
  const toolTurn = page.getByTestId('turn').filter({ hasText: `wb_echo {"text":"${tag}"}` });
  await expect(toolTurn.getByTestId('reply')).toContainText(`WB-ECHO:${tag}`, { timeout: 120_000 });
  await expect(toolTurn.getByTestId('tool-source').first()).toContainText('插件');
  await expect(toolTurn.getByTestId('reported').first()).toBeVisible();

  // 4. Disable the tool row for myself (preview warns about the rebuild), restart, and the tool is gone; the skill stays.
  await openInstalled(page);
  await page.getByTestId('plugin-card').filter({ hasText: '工作台示例插件' }).click();
  await page.getByTestId('row-switch-fx-wb-tool').click();
  await expect(page.getByTestId('impact-rebuild')).toBeVisible();
  await confirmDialog(page);
  await expect(page.getByTestId('row-switch-fx-wb-tool')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('nav-settings').click();
  await page.getByTestId('restart-now').click();
  await page.getByRole('button', { name: /立即重启/ }).last().click();
  await expect(page.getByTestId('restart-ready')).toBeVisible({ timeout: 300_000 });
  await page.keyboard.press('Escape'); // settings is a modal (spec 042 2026-11-23)
  await newSession(page);
  await send(page, `[[say:@tools]] ${tag}-t`);
  const toolsTurn = page.getByTestId('turn').filter({ hasText: `${tag}-t` });
  await expect(toolsTurn.getByTestId('reply')).toContainText('TOOLS:', { timeout: 300_000 });
  await expect(toolsTurn.getByTestId('reply')).not.toContainText('wb_echo');
  await input.fill('/');
  await expect(page.getByTestId('skill-option').filter({ hasText: 'wb-notes' })).toBeVisible({ timeout: 120_000 });
  await input.fill('');

  // 5. Uninstall (confirmation with the impact preview): the plugin leaves "已安装".
  await openInstalled(page);
  await page.getByTestId('plugin-card').filter({ hasText: '工作台示例插件' }).click();
  await page.getByTestId('uninstall').click();
  await expect(page.getByTestId('confirm-impact')).toBeVisible();
  await confirmDialog(page);
  await openInstalled(page);
  await expect(page.getByTestId('plugin-card').filter({ hasText: '工作台示例插件' })).toHaveCount(0);

  // AC2: only Guling's own resources and interfaces; no token, frame, embed or object on the page.
  await test.step('REQ-CH-008 全程只请求古灵自己的资源与接口', async () => {
    expect(requests.bad, '对 DSH Web 资源或其他源的请求').toEqual([]);
    expect(await page.locator('iframe, embed, object').count()).toBe(0);
  });
});
