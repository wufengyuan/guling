// Spec 044 AC18 (T015) on the real stack: the synthetic data plugin sample in the demo tenant (the data runner of the
// development stack is pinned to it, so this suite uses the demo tenant through the tools/stack custody copy, like the
// isolation suites; the rest of the browser suite keeps its fresh tenant). The administrator side runs through the API
// (import, review, opening, space install, allowlist, registration through the runner's DNS, bindings and the tool
// confirmation — the console pages are step 9.7); a fresh synthetic member then calls `mcp__synth__list_ward_patients`
// in a new session: the timeline shows the result with patient numbers as handles and the synthetic phone numbers in the
// notes redacted, the evidence panel's "数据证据" shows the data gateway's record, and the L3 export tool never returns
// data. No CSP violation, no request to a DSH web interface. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';
import { caller, ensureConfigured, ensureInstalled } from '../../tools/stack/src/data-plugin-checks.ts';
import { expect, test } from './fixtures.ts';
import type { Fixture } from './paths.ts';
import { releaseDemoTenantHosts } from './console-helpers.ts';

// Spec 045 (review B): this suite's personal instances (demo tenant) are stopped when it ends (shared personal hosts).
test.afterAll(async () => releaseDemoTenantHosts());

test.describe.configure({ mode: 'serial' });

test('REQ-DP-009 合成数据插件经数据网关返回结果、显示数据证据并审计', async ({ page, baseURL }) => {
  test.setTimeout(420_000);
  const env = ensureEnv(ENV_PATH);
  const tenantCode = env.DEMO_TENANT_CODE ?? 'demo-hospital';
  const base = baseURL!;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode, login: 'admin', password: env.DEMO_ADMIN_PASSWORD }) });
  expect(login.status).toBe(200);
  const admin = caller(base, login.headers.getSetCookie().find((c) => c.startsWith('guling_session='))!.split(';')[0]!);
  const tenantId = ((await (await admin('GET', '/api/me')).json()) as { tenantId: string }).tenantId;
  // Administrator (API): the sample installed at space scope in its own space, sources bound, read tools confirmed.
  const { installId, spaceId } = await ensureInstalled(base, env, admin);
  await ensureConfigured(admin, tenantId, installId);
  const detail = (await (await admin('GET', `/api/admin/data-plugins/${installId}`)).json()) as { sandbox: string; toolList: { tool: string; state: string }[] };
  expect(detail.sandbox).toBe('ready');
  expect(detail.toolList.find((t) => t.tool === 'list_ward_patients')?.state).toBe('confirmed');
  // The sample's tools are `scopeSupport: none`: listed only when the session's decided scope is `space`.
  const cfg = (await (await admin('GET', `/api/admin/spaces/${spaceId}/config`)).json()) as { revision: number; config: Record<string, unknown> };
  if (cfg.config.defaultScope !== 'space') expect((await admin('PUT', `/api/admin/spaces/${spaceId}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } })).status).toBe(200);
  // A fresh synthetic member of that space.
  const tag = randomBytes(3).toString('hex');
  const who = { login: `e2e-dp-${tag}`, password: `e2e-dp-${tag}-Aa1-${randomBytes(6).toString('hex')}`, displayName: `端到端数据插件成员${tag}` };
  const m = await admin('POST', '/api/admin/members', { login: who.login, displayName: who.displayName, password: who.password });
  expect(m.status).toBe(201);
  expect((await admin('PUT', `/api/admin/spaces/${spaceId}/members/${((await m.json()) as { id: string }).id}`, { roles: ['member'] })).status).toBe(200);

  const dshWeb: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.origin !== new URL(base).origin || /^\/(dsh|_dsh)\b/.test(u.pathname)) dshWeb.push(r.url());
  });
  const fx: Fixture = { tenantCode } as Fixture;
  await page.goto('/');
  await page.getByLabel('租户代码').fill(fx.tenantCode);
  await page.getByLabel('账号').fill(who.login);
  await page.getByLabel('密码').fill(who.password);
  await page.getByRole('button', { name: /^登\s*录$/ }).click();
  await expect(page.getByText(who.displayName)).toBeVisible();
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/sessions');
  await page.getByRole('dialog').getByRole('button', { name: /^\s*创\s*建\s*$/ }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  const sessionId = ((await res.json()) as { id: string }).id;

  const input = page.getByPlaceholder('描述您的问题');
  const marker = `E2E-DP-${tag}`;
  await input.fill(`${marker} [[call:mcp__synth__list_ward_patients {"ward":"W1"}]]`);
  await input.press('Enter');
  const turn = page.getByTestId('turn').filter({ hasText: marker });
  await expect(turn.getByTestId('reply')).toBeVisible({ timeout: 180_000 });
  if ((await turn.getByTestId('steps').count()) === 0) await turn.getByRole('button', { name: /执行过程/ }).click();
  await turn.getByRole('button', { name: /mcp__synth__list_ward_patients/ }).first().click();
  const output = page.getByTestId('evidence-output');
  // Patient numbers became handles and the notes' synthetic phone numbers were redacted (never the raw values).
  await expect(output).toContainText('rows');
  await expect(output).not.toContainText(/P00\d\d/);
  await expect(output).not.toContainText(/1380013800\d/);
  // "数据证据": the data gateway's own record of this call.
  const evidence = page.getByTestId('data-evidence');
  await expect(evidence).toContainText('数据证据');
  await expect(evidence).toContainText('数据插件：合成数据插件样例', { timeout: 30_000 });
  await expect(evidence).toContainText('服务器与工具：synth / list_ward_patients');
  await expect(evidence).toContainText('句柄化标识');
  await expect(evidence).toContainText('对应方式');

  // The L3 export tool never returns data to a personal instance (not listed; a call by name gets nothing).
  const marker2 = `E2E-DP3-${tag}`;
  await input.fill(`${marker2} [[call:mcp__synth__export_cohort {"ward":"W1"}]]`);
  await input.press('Enter');
  const turn2 = page.getByTestId('turn').filter({ hasText: marker2 });
  await expect(turn2.getByTestId('reply')).toBeVisible({ timeout: 180_000 });
  await expect(turn2).not.toContainText(/P00\d\d/);
  const allowed = await (await admin('GET', `/api/admin/data-plugins/${installId}`)).json();
  expect(JSON.stringify(allowed)).not.toContain('1380013800');
  // The gateway audited the first call (allow) for this session; nothing was allowed for the export tool.
  const evidenceApi = (await (await page.request.get(`/api/sessions/${sessionId}/data-evidence`)).json()) as { records: { tool: string; decision: string }[] };
  expect(evidenceApi.records.some((r) => r.tool === 'list_ward_patients' && r.decision !== 'deny')).toBe(true);
  expect(evidenceApi.records.some((r) => r.tool === 'export_cohort' && r.decision !== 'deny')).toBe(false);
  await page.request.delete(`/api/sessions/${sessionId}`);
  expect(dshWeb, 'DSH Web 请求').toEqual([]);
});
