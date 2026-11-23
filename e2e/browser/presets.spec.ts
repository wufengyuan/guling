// Spec 036 AC15 on the real stack: an author builds a draft in the Agent factory and trial-runs it; submits; another
// account (the space owner) approves it in the console; a third account (a member) sees and uses it in the new-session
// dialog — and never sees the draft. Synthetic users and text only.
import { randomBytes } from 'node:crypto';
import { cjk, expect, login, test, watchCsp } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test.describe.configure({ mode: 'serial' });

test('REQ-FAC-001 / REQ-FAC-002 Agent 工厂：草稿 → 试跑 → 提交 → 他人审核 → 第三人在对话框中看到并使用', async ({ browser, page, request, fx }) => {
  const tag = randomBytes(3).toString('hex');
  const title = `出院小结助手${tag}`;
  const name = `discharge-${tag}`;
  const instructions = `你是病区的出院小结助手（合成说明 ${tag}）。\n输出使用 SOAP 格式。`;
  // Setup through the admin API: an author (developer) and a reviewer (space owner) in the fixture space.
  expect((await request.post('/api/auth/login', { data: { tenantCode: fx.tenantCode, login: fx.admin.login, password: fx.admin.password } })).status()).toBe(200);
  const space = ((await (await request.get('/api/admin/spaces')).json()) as { id: string; name: string }[]).find((s) => s.name === fx.spaceName)!;
  const password = `e2e-preset-${tag}-Aa1`;
  const accounts: Record<'author' | 'reviewer', { login: string; password: string; displayName: string }> = {
    author: { login: `e2e-pdev-${tag}`, password, displayName: `端到端开发者${tag}` },
    reviewer: { login: `e2e-powner-${tag}`, password, displayName: `端到端负责人${tag}` },
  };
  for (const [key, roles] of [['author', ['developer']], ['reviewer', ['space_owner']]] as const) {
    const a = accounts[key];
    const m = await request.post('/api/admin/members', { data: { login: a.login, displayName: a.displayName, password: a.password } });
    expect(m.status(), await m.text()).toBe(201);
    expect((await request.put(`/api/admin/spaces/${space.id}/members/${(await m.json()).id}`, { data: { roles } })).status()).toBe(200);
  }

  // Author: Agent factory → new draft → save → trial run (a trial session, only visible to the author).
  await login(page, fx, accounts.author);
  await page.getByRole('button', { name: 'Agent 工厂' }).click();
  await page.getByRole('button', { name: '新建草稿' }).click();
  await page.getByLabel('名称').fill(name);
  await page.getByLabel('标题').fill(title);
  await page.getByLabel('角色说明').fill(instructions);
  await page.getByRole('button', { name: cjk('保存') }).click();
  await expect(page.getByTestId('draft-item').filter({ hasText: title })).toContainText('编辑中');
  await page.getByRole('button', { name: cjk('检查') }).click();
  await expect(page.getByTestId('check-result')).toContainText('检查通过');
  await page.getByRole('button', { name: cjk('试跑') }).click();
  await expect(page.getByTestId('session-header-preset')).toHaveText(`${title} · 草稿`);
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill(`E2E-TRIAL-${tag} 你好`);
  await input.press('Enter');
  await expect(page.getByTestId('reply').first()).toContainText('收到');
  await expect(page.getByRole('listitem').filter({ hasText: `E2E-TRIAL-${tag}` }).getByTestId('session-trial')).toHaveText('试跑（仅你可见）');
  // Submit for review.
  await page.getByRole('button', { name: 'Agent 工厂' }).click();
  await page.getByTestId('draft-item').filter({ hasText: title }).click();
  await page.getByRole('button', { name: '提交审核' }).click();
  await expect(page.getByTestId('draft-item').filter({ hasText: title })).toContainText('待审核');

  // Third account (member): the draft appears nowhere — not in the dialog, not through the API.
  const memberContext = await browser.newContext();
  const memberViolations = await watchCsp(memberContext);
  const member = await memberContext.newPage();
  await login(member, fx, fx.doctor);
  expect(((await (await member.request.get('/api/me/preset-drafts')).json()) as unknown[]).length).toBe(0);
  await member.getByTestId('nav-new-session').click();
  await member.getByTestId('landing-options').click();
  const dialog = member.getByRole('dialog', { name: '新建会话' });
  await dialog.getByLabel('Agent（preset）').click();
  await expect(member.locator('.ant-select-item-option', { hasText: title })).toHaveCount(0);
  await member.keyboard.press('Escape');
  await dialog.getByRole('button', { name: cjk('取消') }).click();

  // Reviewer (space owner, not the author): console → Agent 审核 → approve.
  const reviewerContext = await browser.newContext();
  const reviewerViolations = await watchCsp(reviewerContext);
  const reviewer = await reviewerContext.newPage();
  await login(reviewer, fx, accounts.reviewer);
  await reviewer.getByRole('button', { name: cjk('管理') }).click();
  await reviewer.getByRole('menuitem', { name: 'Agent 审核' }).click();
  await reviewer.getByTestId('review-item').filter({ hasText: title }).getByRole('button', { name: cjk('审核') }).click();
  const detail = reviewer.getByTestId('review-detail');
  await expect(detail).toContainText(`合成说明 ${tag}`);
  await expect(detail).toContainText('说明不是安全边界');
  await detail.getByRole('button', { name: '批准发布' }).click();
  await expect(reviewer.getByTestId('published-item').filter({ hasText: title })).toContainText('第 1 版');

  // Member: the published preset is listed with its full instructions; a session with it shows agent and version.
  await member.reload();
  await member.getByTestId('nav-new-session').click();
  await member.getByTestId('landing-options').click();
  await dialog.getByLabel('Agent（preset）').click();
  await member.locator('.ant-select-item-option', { hasText: `${title} · 第 1 版` }).click();
  await dialog.getByText('查看说明').click();
  await expect(dialog.getByTestId('preset-instructions')).toContainText(`合成说明 ${tag}`);
  await dialog.getByRole('button', { name: cjk('创建') }).click();
  await expect(member.getByTestId('session-header-preset')).toHaveText(`${title} · 第 1 版`);
  const memberInput = member.getByPlaceholder('描述您的问题');
  await memberInput.fill(`E2E-PRESET-${tag} 你好`);
  await memberInput.press('Enter');
  await expect(member.getByTestId('reply').first()).toContainText('收到');

  // The nonprod host is pinned to one tenant while trial instances run (R92): close the author's trial session so
  // other tenants (stack:fault, another e2e tenant) are not blocked for the session's lifetime.
  for (const x of (await (await page.request.get('/api/sessions')).json()) as { id: string; status: string; trial?: boolean }[]) if (x.trial === true && x.status === 'active') await page.request.delete(`/api/sessions/${x.id}`);
  await memberContext.close();
  await reviewerContext.close();
  expect(memberViolations, 'CSP 违规').toEqual([]);
  expect(reviewerViolations, 'CSP 违规').toEqual([]);
});
