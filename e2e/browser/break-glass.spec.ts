// Spec 017 AC12–AC16 on the real stack: a member starts break-glass, sees the red banner, ends it and is offered a new
// session; an auditor finds the record in red in the console report and reviews it. Synthetic users and text only.
import { randomBytes } from 'node:crypto';
import { cjk, expect, login, test, watchCsp } from './fixtures.ts';
import { releaseSuiteHosts } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test.describe.configure({ mode: 'serial' });

const REASON = '急诊抢救，需要临时查看本病区全部患者的检验结果';
const NOTE = '抢救记录完整，访问范围与理由一致';

test('REQ-TEN-007 紧急访问：发起 → 红色横幅与倒计时 → 结束 → 建议新建会话 → 审计员审查', async ({ browser, page, request, fx }) => {
  // Setup through the admin API: the fixture tenant has an active auditor, so a cap above 0 is accepted (AC11).
  const signedIn = await request.post('/api/auth/login', { data: { tenantCode: fx.tenantCode, login: fx.admin.login, password: fx.admin.password } });
  expect(signedIn.status()).toBe(200);
  const spaces = (await (await request.get('/api/admin/spaces')).json()) as { id: string; name: string }[];
  const space = spaces.find((s) => s.name === fx.spaceName)!;
  const current = (await (await request.get(`/api/admin/spaces/${space.id}/config`)).json()) as { revision: number; config: Record<string, unknown> };
  const saved = await request.put(`/api/admin/spaces/${space.id}/config`, { data: { revision: current.revision, config: { ...current.config, defaultScope: 'own', defaultPurpose: 'clinical', breakGlassMaxMinutes: 30 } } });
  expect(saved.status(), await saved.text()).toBe(200);

  // Member: a clinical session in that space.
  await login(page, fx, fx.doctor);
  await page.getByTestId('nav-new-session').click();
  await page.getByTestId('landing-options').click();
  await page.getByRole('dialog').getByRole('button', { name: cjk('创建') }).click();
  const prefix = `E2E-BG-${randomBytes(3).toString('hex')}`;
  const input = page.getByPlaceholder('描述您的问题');
  await input.fill(`${prefix} 急诊会话`);
  await input.press('Enter');
  await expect(page.getByTestId('reply').first()).toContainText('收到');
  await expect(page.getByTestId('session-header-purpose')).toHaveText('临床诊疗');

  // Start with a reason; the dialog shows the space's cap.
  await page.getByRole('button', { name: '紧急访问', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '发起紧急访问' });
  await expect(dialog).toContainText('本空间上限 30 分钟');
  await dialog.getByLabel('理由').fill(REASON);
  const started = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/break-glass'));
  await dialog.getByRole('button', { name: '确认发起' }).click();
  expect((await started).status()).toBe(201);
  expect((await started).url()).not.toContain(encodeURIComponent(REASON.slice(0, 4)));

  // Red banner with a countdown, a red mark in the session list, the start in the record.
  const banner = page.getByTestId('break-glass-banner');
  await expect(banner).toContainText('紧急访问中');
  await expect(page.getByTestId('break-glass-countdown')).toHaveText(/^剩余 1[45]:\d\d$/);
  await expect(page.getByRole('listitem').filter({ hasText: prefix }).getByTestId('session-break-glass')).toBeVisible();
  await expect(page.getByTestId('break-glass-mark').first()).toContainText('开始紧急访问');

  // End early: the banner goes, the record says so, and a new session is suggested.
  await banner.getByRole('button', { name: '结束紧急访问' }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByRole('listitem').filter({ hasText: prefix }).getByTestId('session-break-glass')).toHaveCount(0);
  await expect(page.getByTestId('break-glass-mark').last()).toContainText('结束紧急访问');
  await expect(page.getByTestId('break-glass-used')).toHaveText('本会话曾使用紧急访问');
  const suggestion = page.getByTestId('break-glass-ended');
  await expect(suggestion).toContainText('紧急访问期间获取的数据仍在本会话中，建议新建会话继续');
  await suggestion.getByTestId('nav-new-session').click();
  await suggestion.getByTestId('landing-options').click();
  const next = page.getByRole('dialog', { name: '新建会话' });
  await expect(next).toBeVisible();
  await next.getByRole('button', { name: cjk('取消') }).click();

  // Auditor (own context, own cookie): the ended, unreviewed record is red; review it with a note.
  const context = await browser.newContext();
  const violations = await watchCsp(context);
  const auditor = await context.newPage();
  try {
    await login(auditor, fx, fx.auditor);
    await auditor.getByRole('button', { name: cjk('管理') }).click();
    await auditor.getByRole('menuitem', { name: /紧急访问/ }).click();
    const member = auditor.getByTestId('break-glass-member').filter({ hasText: fx.doctor.displayName });
    const row = member.locator('tr.gl-row-overdue').filter({ hasText: fx.spaceName });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText('已结束 · 待审查');
    await expect(row).toContainText(REASON);
    await row.getByRole('button', { name: cjk('审查') }).click();
    const review = auditor.getByRole('dialog', { name: /审查紧急访问/ });
    await expect(review.locator('.ant-table')).toBeVisible();
    await review.getByText('恰当', { exact: true }).click();
    await review.getByLabel('审查说明').fill(NOTE);
    const reviewed = auditor.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/review'));
    await review.getByRole('button', { name: '提交审查' }).click();
    expect((await reviewed).status()).toBe(200);
    await expect(review).toHaveCount(0);
    await expect(member.locator('tr.gl-row-overdue')).toHaveCount(0);
    await auditor.getByText('全部', { exact: true }).click();
    const done = auditor.getByTestId('break-glass-member').filter({ hasText: fx.doctor.displayName }).getByRole('row').filter({ hasText: NOTE });
    await expect(done).toContainText('已审查 · 恰当');
    expect(violations, 'CSP 违规').toEqual([]);
  } finally {
    await context.close();
  }
});
