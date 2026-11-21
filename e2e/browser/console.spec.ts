// Spec 008 AC4: a plain tenant admin manages spaces, members, configuration and the model catalogue.
import { randomBytes } from 'node:crypto';
import { cjk, expect, login, test } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test('REQ-CH-002 AC4 管理链路：建空间、加成员、改配置、登记本地模型', async ({ page, fx }) => {
  await login(page, fx, fx.admin);
  await page.getByRole('button', { name: cjk('管理') }).click();
  await page.getByRole('menuitem', { name: '空间' }).click();

  const spaceName = `端到端外科-${randomBytes(2).toString('hex')}`;
  await page.getByPlaceholder('新空间名称').fill(spaceName);
  await page.getByRole('button', { name: '创建空间' }).click();
  const row = page.getByRole('row').filter({ hasText: spaceName });
  await expect(row).toBeVisible();

  // Members drawer: add the doctor.
  await row.getByRole('button', { name: cjk('成员') }).click();
  const members = page.getByRole('dialog', { name: `${spaceName} · 成员` });
  await members.getByRole('combobox', { name: '选择要加入的成员' }).click();
  await page.getByTitle(`${fx.doctor.displayName}（${fx.doctor.login}）`).click();
  await members.getByRole('button', { name: cjk('加入') }).click();
  await expect(members.locator('.ant-table')).toContainText(fx.doctor.displayName);
  await members.getByRole('button', { name: '关闭' }).click();
  await expect(members).toBeHidden();

  // Configuration drawer: change the default purpose; the revision goes up by one.
  await row.getByRole('button', { name: cjk('配置') }).click();
  const config = page.getByTestId('space-config');
  const before = Number(/配置版本 (\d+)/.exec((await config.locator('p').first().textContent()) ?? '')?.[1]);
  expect(Number.isInteger(before)).toBe(true);
  await config.getByLabel('科研').check();
  await config.getByRole('button', { name: '保存配置' }).click();
  await expect(config.locator('p').first()).toContainText(`配置版本 ${before + 1}`);
  const drawer = page.getByRole('dialog', { name: `${spaceName} · 配置` });
  await drawer.getByRole('button', { name: '关闭' }).click();
  await expect(drawer).toBeHidden();

  // Model catalogue: an in-domain Ollama model.
  await page.getByRole('menuitem', { name: '模型目录' }).click();
  await page.getByRole('button', { name: /添加模型/ }).click();
  const dialog = page.getByRole('dialog', { name: '添加模型' });
  await dialog.getByLabel('虚拟名').fill('e2e-qwen');
  await dialog.getByLabel('后端模型名').fill('qwen2.5:7b');
  await dialog.getByRole('button', { name: cjk('保存') }).click();
  await expect(page.getByRole('row').filter({ hasText: 'e2e-qwen' })).toContainText('qwen2.5:7b');
});
