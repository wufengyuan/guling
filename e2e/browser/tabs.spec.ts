// Spec 008 AC5 (spec 006 carry-over): two tabs on one session show the same events, live.
import { randomBytes } from 'node:crypto';
import { cjk, expect, login, test } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test('REQ-CH-001 AC5 多标签一致：另一标签不刷新即收到，两边事件一致', async ({ context, page, fx }) => {
  await login(page, fx, fx.doctor);
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  await page.getByRole('dialog').getByRole('button', { name: cjk('创建') }).click();
  const prefix = `E2E-${randomBytes(3).toString('hex')}`;
  const inputA = page.getByPlaceholder('描述您的问题');
  await inputA.fill(`${prefix} 第一条消息`);
  await inputA.press('Enter');
  await expect(page.getByTestId('reply').first()).toContainText('收到');

  // Same browser context (shared cookie): tab B opens the same session by its unique title.
  const pageB = await context.newPage();
  await pageB.goto('/');
  await pageB.getByRole('listitem').filter({ hasText: prefix }).click();
  await expect(pageB.getByTestId('turn')).toHaveCount(1);

  await inputA.fill(`${prefix} 第二条消息`);
  await inputA.press('Enter');
  // B receives the second turn without reloading.
  await expect(pageB.getByTestId('turn')).toHaveCount(2);
  await expect(pageB.getByTestId('reply').nth(1)).toContainText('第二条消息');
  await expect(page.getByTestId('reply').nth(1)).toContainText('第二条消息');
  await expect(page.locator('.gl-turn.is-open')).toHaveCount(0);
  await expect(pageB.locator('.gl-turn.is-open')).toHaveCount(0);

  const texts = async (p: typeof page) => p.getByTestId('turn').allInnerTexts();
  expect(await texts(pageB)).toEqual(await texts(page));
});
