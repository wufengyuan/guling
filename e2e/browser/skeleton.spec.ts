// Spec 008 AC2 (main chain) and AC3 (audit chain) on the real stack: DSH + scripted model.
import { randomBytes } from 'node:crypto';
import { cjk, expect, login, test, watchCsp } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test.describe.configure({ mode: 'serial' });

let sessionId = '';

test('REQ-CH-001 REQ-APR-001 AC2 主链路：对话 → agent 提问 → 医生回答 → 时间线与证据 → 关闭', async ({ page, fx }) => {
  // The document is served under the CSP (not a dev server): only then does "0 violations" mean anything.
  const index = await page.request.get('/');
  expect(index.headers()['content-security-policy']).toContain("default-src 'self'");

  await login(page, fx, fx.doctor);
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/sessions');
  await page.getByRole('dialog').getByRole('button', { name: cjk('创建') }).click();
  sessionId = ((await (await created).json()) as { id: string }).id;
  expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);

  const prefix = `E2E-${randomBytes(3).toString('hex')}`;
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill(`${prefix} [[call:mcp__guling__ask_user {"question":"端到端：请选择方案","options":["甲","乙"]}]]`);
  await input.press('Enter');

  const todo = page.getByTestId('todo').filter({ hasText: '端到端：请选择方案' });
  await expect(todo).toContainText('由 agent 提出');
  await expect(page.getByTestId('conversation')).toContainText('mcp__guling__ask_user');
  await todo.getByRole('button', { name: '甲', exact: true }).click();
  await expect(todo).toHaveCount(0);

  const delivered = page.getByTestId('turn').filter({ hasText: '待办处理结果' });
  await expect(delivered).toBeVisible();
  await expect(delivered.getByTestId('reply')).toContainText('收到：[古灵待办');

  // Evidence of the tool call in the first turn (its steps may be folded once the turn is done).
  const first = page.getByTestId('turn').first();
  if ((await first.getByTestId('steps').count()) === 0) await first.getByRole('button', { name: /执行过程/ }).click();
  await first.getByRole('button', { name: /mcp__guling__ask_user/ }).click();
  await expect(page.getByTestId('evidence-output')).toContainText('问题已发送给用户');

  const row = page.getByRole('listitem').filter({ hasText: prefix });
  await row.getByRole('button', { name: '关闭会话' }).click();
  await page.locator('.ant-popconfirm').getByRole('button', { name: /确\s*定|OK/ }).click();
  await expect(page.getByTestId('readonly')).toContainText('会话已结束，请新建会话');
});

test('REQ-AUD-002 AC3 审计链路：审计员按会话查询并校验审计链', async ({ browser, fx }) => {
  expect(sessionId, 'AC2 必须先通过').not.toBe('');
  // Own browser context: the auditor's cookie never overwrites the doctor's; CSP counted separately.
  const context = await browser.newContext();
  const violations = await watchCsp(context);
  const page = await context.newPage();
  try {
    await login(page, fx, fx.auditor);
    await page.getByRole('button', { name: cjk('管理') }).click();
    await page.getByRole('menuitem', { name: '审计' }).click();
    await page.getByLabel('会话').fill(sessionId);
    await page.getByRole('button', { name: cjk('查询') }).click();
    const table = page.locator('.ant-table');
    for (const type of ['session.created', 'approval.requested', 'approval.decided', 'session.closed']) {
      await expect(table.getByText(type, { exact: true }).first()).toBeVisible();
    }
    await page.getByRole('button', { name: '校验审计链' }).click();
    await expect(page.getByTestId('verify-result')).toContainText('审计链完整');
    expect(violations, 'CSP 违规').toEqual([]);
  } finally {
    await context.close();
  }
});
