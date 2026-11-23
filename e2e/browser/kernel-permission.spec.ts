// Spec 040 AC10 / AC19 on the real stack: in the member's personal instance DSH asks before a command writes outside the
// workspace; the request becomes a card ("由实例报告", 允许一次 / 拒绝). Allow once → the write happens; reject → it does
// not. Spec 042 AC11: the same card also appears in the conversation; answering it there settles the to-do as well.
// Synthetic paths and text only.
import { randomBytes } from 'node:crypto';
import { cjk, expect, login, test } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test('REQ-APR-005 内核权限请求以卡片出现在对话中并可允许一次或拒绝', async ({ page, fx }) => {
  test.setTimeout(240_000);
  await login(page, fx, fx.doctor);
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/sessions');
  await page.getByRole('dialog').getByRole('button', { name: cjk('创建') }).click();
  expect((await created).status()).toBe(201);
  const tag = randomBytes(3).toString('hex');
  const input = page.getByPlaceholder('描述您的问题');
  const write = (name: string) =>
    `[[call:bash ${JSON.stringify({ command: `echo E2E > /inst/home/e2e-${tag}-${name}.txt && echo written-${tag}-${name}`, description: '在工作区外写文件', sandbox_permissions: 'danger-full-access', justification: '端到端测试（合成）' })}]]`;

  // 1. Allow once in the conversation (spec 042 AC11): the card names the tool, says the content is reported by the
  // instance; the command then runs and the to-do disappears too.
  await input.fill(write('allowed'));
  await input.press('Enter');
  const inline = page.getByTestId('conversation').getByTestId('todo').filter({ has: page.getByTestId('kernel-permission') }).filter({ hasText: `e2e-${tag}-allowed` });
  const todo = page.getByTestId('right-panel').getByTestId('todo').filter({ has: page.getByTestId('kernel-permission') }).filter({ hasText: `e2e-${tag}-allowed` });
  await expect(inline).toBeVisible({ timeout: 60_000 });
  await expect(inline).toContainText('内核权限请求：bash');
  await expect(inline).toContainText('由实例报告');
  await inline.getByRole('button', { name: '允许一次' }).click();
  await expect(inline).toHaveCount(0);
  await expect(todo).toHaveCount(0);
  await expect(page.getByTestId('turn').filter({ hasText: `e2e-${tag}-allowed` }).getByTestId('reply')).toContainText(`written-${tag}-allowed`, { timeout: 60_000 });

  // The command does not run when rejected (the file is absent afterwards).
  await input.fill(write('rejected'));
  await input.press('Enter');
  // 2. Reject from the to-do panel.
  const second = page.getByTestId('right-panel').getByTestId('todo').filter({ has: page.getByTestId('kernel-permission') }).filter({ hasText: `e2e-${tag}-rejected` });
  await expect(second).toBeVisible({ timeout: 60_000 });
  await second.getByRole('button', { name: cjk('拒绝') }).click();
  await expect(second).toHaveCount(0);
  await expect(page.getByTestId('turn').filter({ hasText: `e2e-${tag}-rejected` }).getByTestId('reply')).toBeVisible({ timeout: 60_000 });
  const check = `CHECK-${tag}`;
  await input.fill(`[[call:bash ${JSON.stringify({ command: `ls /inst/home; echo ${check}`, description: '列出家目录' })}]]`);
  await input.press('Enter');
  const listed = page.getByTestId('turn').filter({ hasText: `ls /inst/home` }).getByTestId('reply');
  await expect(listed).toContainText(check, { timeout: 60_000 });
  await expect(listed).toContainText(`e2e-${tag}-allowed.txt`);
  await expect(listed).not.toContainText(`e2e-${tag}-rejected.txt`);
});
