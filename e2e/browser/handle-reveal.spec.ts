// Spec 023 AC14 (T011, REQ-DP-004) on the real stack: the doctor's clinical session searches the synthetic connector; in
// the evidence panel a handle is revealed by clicking "显示" and hides itself after 120 seconds (fake clock); a write
// to-do raised with that handle shows the record number on its card automatically; a message containing the shown value
// is sent with the handle instead; a research session offers no "显示" button. Written in step 4.11 while the stack was
// held by the verification agent: not run yet. Synthetic data only.
import type { Page } from '@playwright/test';
import { cjk, expect, login, test } from './fixtures.ts';
import { api, releaseSuiteHosts } from './console-helpers.ts';

test.describe.configure({ mode: 'serial' });
test.afterAll(async () => releaseSuiteHosts());

const TOOLS = ['synth_patient_search', 'synth_order_draft'];

async function newSession(page: Page, purpose?: string): Promise<string> {
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  const dialog = page.getByRole('dialog');
  if (purpose !== undefined) await dialog.getByText(purpose, { exact: true }).click();
  const created = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/sessions');
  await dialog.getByRole('button', { name: cjk('创建') }).click();
  const res = await created;
  expect(res.status()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

test('REQ-DP-004 待办卡片显示病历号、时间线显示后 120 秒自动隐藏、无权限只见句柄、发送前替换', async ({ page, fx }) => {
  test.setTimeout(300_000);
  // The run's space lets members search and draft orders (added to whatever the allowlist already holds).
  const spaces = (await api(fx.admin, 'GET', '/api/admin/spaces')).json as unknown as { id: string; name: string }[];
  const space = spaces.find((s) => s.name === fx.spaceName)!;
  const cfg = (await api(fx.admin, 'GET', `/api/admin/spaces/${space.id}/config`)).json as { revision: number; config: { toolAllowlist?: Record<string, string[]> } };
  const allow = cfg.config.toolAllowlist ?? {};
  const merged = { ...allow, member: [...new Set([...(allow.member ?? []), ...TOOLS])] };
  expect((await api(fx.admin, 'PUT', `/api/admin/spaces/${space.id}/config`, { revision: cfg.revision, config: { ...cfg.config, toolAllowlist: merged } })).status).toBe(200);

  await page.clock.install();
  await login(page, fx, fx.doctor);
  await newSession(page);
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill('[[call:mcp__guling__synth_patient_search {}]]');
  await input.press('Enter');

  // 1. Timeline → evidence panel: the tool output carries handle markers with "显示".
  const step = page.getByTestId('steps').locator('.gl-step.is-tool').filter({ hasText: 'synth_patient_search' }).first();
  await expect(step).toBeVisible({ timeout: 90_000 });
  await step.click();
  const evidence = page.getByTestId('evidence');
  const marker = evidence.getByTestId('handle').first();
  await expect(marker).toBeVisible({ timeout: 30_000 });
  const handle = (await marker.getAttribute('title'))!;
  expect(handle).toMatch(/^h_[a-z2-7]{20}$/);
  const revealed = page.waitForResponse((r) => r.url().endsWith('/handle-reveals'));
  await marker.getByTestId('reveal-one').click();
  const res = await revealed;
  expect(res.headers()['cache-control']).toBe('no-store');
  const value = ((await res.json()) as { results: { value: string }[] }).results[0]!.value;
  expect(value).toMatch(/^SYN\d{8}$/);
  await expect(evidence.getByTestId('revealed').first()).toContainText(value);
  await expect(page.getByTestId('revealed-list')).toContainText(value);

  // 2. Send-time replacement: the shown value goes back to its handle.
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/messages'));
  await input.fill(`[[say:收到]] 请核对 ${value}`);
  await input.press('Enter');
  const body = (await sent).postDataJSON() as { text: string };
  expect(body.text).toContain(handle);
  expect(body.text).not.toContain(value);

  // 3. 120 seconds later the value is gone (fake clock).
  await page.clock.fastForward(121_000);
  await expect(evidence.getByTestId('revealed')).toHaveCount(0);

  // 4. A write to-do with that handle: its card shows the record number by itself.
  await input.fill(`[[call:mcp__guling__synth_order_draft ${JSON.stringify({ patient: handle, drug: '合成药品', dose: '1g', frequency: 'qd' })}]]`);
  await input.press('Enter');
  const card = page.getByTestId('right-panel').getByTestId('todo').filter({ hasText: handle }).first();
  await expect(card).toBeVisible({ timeout: 90_000 });
  await expect(card.getByTestId('todo-involved')).toContainText(value, { timeout: 30_000 });
  await card.getByRole('button', { name: cjk('拒绝') }).click();

  // 5. A research session: handles only, no "显示".
  await newSession(page, '科研');
  await input.fill('[[say:合成]] 这是句柄 h_aaaaaaaaaaaaaaaaaaaa');
  await input.press('Enter');
  const research = page.getByTestId('turn').last().getByTestId('handle').first();
  await expect(research).toBeVisible({ timeout: 60_000 });
  await expect(research.getByTestId('reveal-one')).toHaveCount(0);
  await expect(research).toHaveAttribute('title', '该用途不显示真实标识');
});
