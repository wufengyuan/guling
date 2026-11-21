// Spec 038 (step 6.4) on the real stack: an author creates a connector plugin in the Agent factory, uploads a source
// bundle (as `pnpm plugin:pack` writes it), checks it on a gVisor trial runner, calls its tool in a trial session (on
// the nonprod runtime host), submits it; the space owner (not the author) reviews the full source and approves it in
// the console. Until T001b the production class is disabled: the published plugin shows "等待上线" with that reason.
// Synthetic users, synthetic reference table.
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cjk, expect, login, test, watchCsp } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test.describe.configure({ mode: 'serial' });

const EXAMPLE = join(import.meta.dirname, '../../packages/mcp-kit/examples/plugin-bmi/src');
const bundleOf = (name: string) => {
  const files: Record<string, string> = {};
  for (const f of readdirSync(EXAMPLE)) files[`src/${f}`] = readFileSync(join(EXAMPLE, f), 'utf8').replaceAll("'p-bmi'", `'${name}'`);
  return { format: 1, name, files };
};

test('REQ-FAC-004 插件：上传 → 检查 → 试跑 → 提交 → 非作者负责人批准（生产类别停用时等待上线）', async ({ browser, page, request, fx }) => {
  test.setTimeout(240_000);
  const tag = randomBytes(3).toString('hex');
  const name = `p-bmi-${tag}`;
  expect((await request.post('/api/auth/login', { data: { tenantCode: fx.tenantCode, login: fx.admin.login, password: fx.admin.password } })).status()).toBe(200);
  const space = ((await (await request.get('/api/admin/spaces')).json()) as { id: string; name: string }[]).find((s) => s.name === fx.spaceName)!;
  const password = `e2e-plugin-${tag}-Aa1`;
  const accounts = {
    author: { login: `e2e-pldev-${tag}`, password, displayName: `端到端插件开发者${tag}` },
    reviewer: { login: `e2e-plown-${tag}`, password, displayName: `端到端插件负责人${tag}` },
  };
  for (const [key, roles] of [['author', ['developer']], ['reviewer', ['space_owner']]] as const) {
    const a = accounts[key];
    const m = await request.post('/api/admin/members', { data: { login: a.login, displayName: a.displayName, password: a.password } });
    expect(m.status(), await m.text()).toBe(201);
    expect((await request.put(`/api/admin/spaces/${space.id}/members/${(await m.json()).id}`, { data: { roles } })).status()).toBe(200);
  }

  // Author: factory → 插件 → new → upload the bundle → check (gVisor trial runner) → trial session.
  await login(page, fx, accounts.author);
  await page.getByRole('button', { name: 'Agent 工厂' }).click();
  await page.getByTestId('factory-plugins-tab').click();
  await page.getByTestId('plugin-new').click();
  await page.getByTestId('plugin-name').fill(name);
  await page.getByTestId('plugin-title').fill(`合成 BMI ${tag}`);
  await page.getByTestId('plugin-create').click();
  await expect(page.getByTestId(`plugin-item-${name}`)).toBeVisible();
  await page.locator('input[type=file]').setInputFiles({ name: `${name}.gplugin.json`, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bundleOf(name))) });
  await expect(page.getByText('个文件')).toBeVisible();
  await page.getByTestId('plugin-check').click();
  await expect(page.getByTestId('plugin-check-status')).toHaveText('检查通过', { timeout: 90_000 });
  await expect(page.getByText(`${name}_bmi_category`)).toBeVisible();
  await page.getByTestId('plugin-trial').click();
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill(`E2E-PLUGIN-${tag} [[call:*${name}_bmi_category {"heightCm":170,"weightKg":65}]]`);
  await input.press('Enter');
  // The tool ran in a fresh gVisor sandbox on the author's trial runner: 65 kg / 1.70 m → 22.5, "正常".
  await expect(page.getByTestId('reply').first()).toContainText('正常', { timeout: 90_000 });
  await expect(page.getByRole('listitem').filter({ hasText: `E2E-PLUGIN-${tag}` }).getByTestId('session-trial')).toBeVisible();

  // Submit with the synthetic-data declaration.
  await page.getByRole('button', { name: 'Agent 工厂' }).click();
  await page.getByTestId('factory-plugins-tab').click();
  await page.getByTestId(`plugin-item-${name}`).click();
  await page.getByTestId('plugin-declare').check();
  await page.getByTestId('plugin-submit').click();
  await expect(page.getByTestId(`plugin-item-${name}`)).toContainText('待审核');

  // Reviewer (space owner, not the author): console → 插件 → full source → approve.
  const reviewerContext = await browser.newContext();
  const violations = await watchCsp(reviewerContext);
  const reviewer = await reviewerContext.newPage();
  await login(reviewer, fx, accounts.reviewer);
  await reviewer.getByRole('button', { name: cjk('管理') }).click();
  await reviewer.getByRole('menuitem', { name: '连接器插件' }).click();
  await reviewer.getByTestId(`plugin-review-${name}`).click();
  const review = reviewer.getByTestId('plugin-review');
  await expect(review.getByTestId('plugin-source').first()).toBeVisible();
  await expect(review).toContainText('合成参考表');
  await review.getByTestId('plugin-approve').click();
  // Production class disabled until T001b: published, waiting for capacity, with the reason shown.
  await expect(reviewer.getByTestId(`plugin-serving-${name}`)).toHaveText('等待上线');
  await expect(reviewer.getByText('生产运行容器尚未启用')).toBeVisible();
  // The nonprod host is pinned to one tenant while trial instances run (R92): close the author's trial session so
  // other tenants (stack:fault, another e2e tenant) are not blocked for the session's lifetime.
  for (const x of (await (await page.request.get('/api/sessions')).json()) as { id: string; status: string; trial?: boolean }[]) if (x.trial === true && x.status === 'active') await page.request.delete(`/api/sessions/${x.id}`);
  await reviewerContext.close();
  expect(violations, 'CSP 违规').toEqual([]);
});
