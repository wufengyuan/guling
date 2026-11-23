// Spec 039 AC13: a member's session runs on their own personal instance (gVisor sandbox on a personal host) and
// completes a turn through the relay, the model gateway's personal listener and back.
import { randomBytes } from 'node:crypto';
import { cjk, expect, login, test } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test('REQ-SES-010 成员会话在个人实例中完成对话', async ({ page, fx }) => {
  await login(page, fx, fx.doctor);
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/sessions');
  await page.getByRole('dialog').getByRole('button', { name: cjk('创建') }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  const marker = `PERSONAL-${randomBytes(3).toString('hex')}`;
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill(`[[say:${marker}]]`);
  await input.press('Enter');
  await expect(page.getByTestId('turn').filter({ hasText: marker }).getByTestId('reply')).toContainText(marker);
  // The member sees exactly their own personal instance(s); the session's purpose has one.
  const mine = (await (await page.request.get('/api/me/instances')).json()) as { instanceClass: string; status: string; purpose: string }[];
  expect(mine.length).toBeGreaterThan(0);
  expect(mine.every((i) => i.instanceClass === 'personal')).toBe(true);
  expect(mine.some((i) => i.status === 'ready')).toBe(true);
});
