// Spec 045 AC15 (roadmap 9.7 completion criterion: REQ-CH-009 item by item) on the real stack, in the run's fresh tenant
// (data plugin items in the demo tenant, whose data runner the development stack pins). Synthetic fixtures `console-demo`
// (a dependency's synthetic sensitive hit, exempted by a platform admin) and `console-build` (a dependency's install
// script, approved by a platform admin). Assertions use rule names and locations only. No CSP violation (fixtures.ts),
// no request to a DSH web interface.
import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';
import { cjk, expect, login, test } from './fixtures.ts';
import { readFixture, type Account } from './paths.ts';
import { api, fixture, marketPrerequisites, openConsole, poll, registerRunFixture, releaseSuiteHosts, runFixture, waitIntake, watchRequests, type RunFixture } from './console-helpers.ts';

// Spec 045 (review B): personal hosts are shared by tenants; this suite's instances are stopped when it ends.
test.afterAll(async () => releaseSuiteHosts());

test.describe.configure({ mode: 'serial' });

const tag = randomBytes(3).toString('hex');
const state: { demoVersion?: string; demoEntry?: string; platformEntry?: string; installId?: string } = {};
/** Spec 045 (docs review D2 item 2): per-run versions of console-demo / console-build and their dependencies. */
const demoFx: RunFixture = runFixture('console-demo', 'console-dep');
const buildFx: RunFixture = runFixture('console-build', 'console-build-dep');
const esc = (s: string) => s.replaceAll('.', '\\.');
/** Logs the demo tenant's admin in through the API and hands the browser the session cookie (the password is never typed into a traced page). */
async function demoAdminPage(page: Page, base: string): Promise<void> {
  const env = ensureEnv(ENV_PATH);
  const auth = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE ?? 'demo-hospital', login: 'admin', password: env.DEMO_ADMIN_PASSWORD }) });
  expect(auth.status).toBe(200);
  const value = auth.headers.getSetCookie().find((c) => c.startsWith('guling_session='))!.split(';')[0]!.slice('guling_session='.length);
  await page.context().clearCookies();
  await page.context().addCookies([{ name: 'guling_session', value, url: base }]);
  await page.goto('/');
}
/** Confirms an antd Popconfirm (not a dialog role). */
const confirmDialog = (page: Page) => page.locator('.ant-popconfirm').last().getByRole('button', { name: /OK|确\s*定|确认/ }).last().click();

test.beforeAll(async () => {
  test.setTimeout(300_000);
  const fx = readFixture();
  await marketPrerequisites(fx.root, ['console-demo', 'console-build']);
  await registerRunFixture(fx.root, demoFx);
  await registerRunFixture(fx.root, buildFx);
  // A platform entry for the openings page: platform-demo imported by root, approved by e2e-padmin2.
  const a = fixture('platform-demo');
  const q = new URLSearchParams({ expectSha256: a.sha256, reviewerId: fx.padmin2!.id, entry: JSON.stringify({ packageName: a.name, title: '平台演示插件（合成）', description: '合成：平台导入与审核' }) });
  const imp = await api(fx.root, 'POST', `/api/platform/market/imports?${q}`, a.bytes, { type: 'application/octet-stream' });
  expect([200, 201], imp.text).toContain(imp.status);
  state.platformEntry = imp.json.entryId as string;
  const m = await waitIntake(fx.root, imp.json.versionId as string, 'platform');
  if (m.state === 'pending-review') expect((await api(fx.padmin2!, 'POST', `/api/platform/market/versions/${imp.json.versionId as string}/decision`, { decision: 'approve', archiveSha256: a.sha256 })).status).toBe(204);
});

test('REQ-CH-009 第 1 条 成员与权限：空间开关与平台市场开放', async ({ page, fx }) => {
  const requests = watchRequests(page);
  // The space owner turns members' personal installs off: the member's install scopes lose "member".
  await login(page, fx, fx.owner!);
  await openConsole(page, 'spaces');
  await page.getByRole('row', { name: new RegExp(fx.spaceName) }).getByRole('button', { name: /配\s*置/ }).click();
  const box = page.getByLabel('允许成员个人安装');
  await expect(box).toBeChecked();
  await box.uncheck();
  await expect(page.getByTestId('member-installs-impact')).toBeVisible();
  await page.getByRole('button', { name: '保存配置' }).click();
  await poll('member install scope', async () => {
    const r = await api(fx.doctor, 'GET', `/api/me/plugins?spaceId=${fx.spaceId!}`);
    return (r.json.installScopes as string[] | undefined)?.includes('member') === false ? true : undefined;
  }, 60_000);
  // Restored for the other suites (the workbench suite installs for a member in this space).
  const cfg = (await api(fx.root, 'GET', `/api/admin/spaces/${fx.spaceId!}/config`)).json as { revision: number; config: Record<string, unknown> };
  expect((await api(fx.root, 'PUT', `/api/admin/spaces/${fx.spaceId!}/config`, { revision: cfg.revision, config: { ...cfg.config, allowMemberPluginInstalls: true } })).status).toBe(200);
  // The tenant admin opens one platform entry, closes it, then opens the whole platform market (second confirmation) and closes it.
  await page.context().clearCookies();
  await login(page, fx, fx.admin);
  await test.step('REQ-CH-009 逐条开放与关闭平台条目', async () => {
    await openConsole(page, 'platform-openings');
    await page.getByTestId('open-@guling-fixture/platform-demo').click();
    await expect(page.getByTestId('close-@guling-fixture/platform-demo')).toBeVisible();
    await page.getByTestId('close-@guling-fixture/platform-demo').click();
    await confirmDialog(page);
    await expect(page.getByTestId('open-@guling-fixture/platform-demo')).toBeVisible();
  });
  await page.getByTestId('open-all-switch').click();
  await expect(page.getByTestId('open-all-confirm')).toBeDisabled();
  await page.getByTestId('open-all-ack').check();
  await page.getByTestId('open-all-confirm').click();
  await expect(page.getByTestId('open-all-switch')).toBeChecked();
  await page.getByTestId('open-all-switch').click();
  await confirmDialog(page);
  await expect(page.getByTestId('open-all-switch')).not.toBeChecked();
  expect(requests.bad).toEqual([]);
});

/** Uploads through the console's dialog (new entry, the archive, the reviewer) and returns the version id. */
async function uploadInConsole(page: Page, a: { name: string; bytes: Buffer }, packageName: string, title: string, reviewer: Account): Promise<string> {
  await openConsole(page, 'market-review');
  await page.getByTestId('upload-open').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByTestId('upload-entry').click();
  await page.getByText('新建条目', { exact: true }).click();
  await dialog.getByLabel('根包名').fill(packageName);
  await dialog.getByLabel('标题').fill(title);
  await dialog.locator('input[type=file]').setInputFiles({ name: `${a.name.split('/').pop()!}.tar`, mimeType: 'application/octet-stream', buffer: a.bytes });
  await dialog.getByTestId('reviewer-select').click();
  await page.getByText(reviewer.displayName, { exact: true }).last().click();
  const uploaded = page.waitForResponse((r) => r.request().method() === 'POST' && /\/api\/admin\/market\/entries\/[^/]+\/versions/.test(new URL(r.url()).pathname));
  await dialog.getByTestId('upload-confirm').click();
  const res = await uploaded;
  expect([200, 201]).toContain(res.status());
  await expect(page.getByTestId('review-page')).toBeVisible();
  return ((await res.json()) as { versionId: string }).versionId;
}

test('REQ-CH-009 第 2 条 市场审核：豁免、构建批准、提交者不可审、另一租户管理员批准', async ({ page, fx }) => {
  test.setTimeout(900_000);
  await login(page, fx, fx.admin);
  // console-demo (this run's versions): the dependency's synthetic hit always puts it in needs-decision.
  const demo = await uploadInConsole(page, demoFx, '@guling-fixture/console-demo', `控制台演示（合成）${tag}`, readFixture().admin2);
  state.demoVersion = demo;
  let m = await waitIntake(fx.admin, demo);
  expect(m.state).toBe('needs-decision');
  {
    // The platform admin establishes the exemption from the request (reviewed list acknowledged, never the matched text).
    const pa = await page.context().browser()!.newContext();
    const pp = await pa.newPage();
    await login(pp, fx, fx.padmin2!);
    await openConsole(pp, 'package-decisions');
    const row = pp.getByTestId('package-requests').getByRole('row', { name: new RegExp(`console-dep.*${esc(demoFx.depVersion)}`) }).first();
    await row.getByTestId('decide-open').click();
    await expect(pp.getByTestId('decision-findings')).toContainText('data/sample.txt');
    await pp.getByLabel('理由').fill('合成依赖的测试数据样本，与公共注册表版本一致');
    await pp.getByTestId('decision-reviewed').check();
    const created = pp.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/platform/market/package-decisions');
    await pp.getByTestId('decision-submit').click();
    expect((await created).status()).toBe(201);
    await pa.close();
    await page.reload();
    const rechecked = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/recheck'));
    await page.getByRole('button', { name: cjk('重新检查') }).click();
    expect((await rechecked).status()).toBe(204);
    m = await waitIntake(fx.admin, demo);
  }
  expect(m.state).toBe('pending-review');
  // The submitter cannot review their own version.
  await page.reload();
  await expect(page.getByTestId('approve')).toBeDisabled();
  await expect(page.getByTestId('decision-block')).toHaveText('你是提交者，不能审核自己的版本');
  // The other tenant admin sees the sensitive scan (rule and location, "已由平台豁免") and the files, then approves.
  await page.context().clearCookies();
  await login(page, fx, readFixture().admin2);
  await openConsole(page, `review/tenant/${demo}`);
  const sens = page.getByTestId('sensitive-findings');
  await expect(sens).toContainText(`${demoFx.depName}@${demoFx.depVersion}`);
  await expect(sens).toContainText('data/sample.txt');
  await expect(sens).toContainText('已由平台豁免');
  await expect(page.getByTestId('file-list')).toContainText('data/sample.txt');
  await page.getByTestId('approve').click();
  await page.getByTestId('approve-confirm').click();
  await expect(page.getByTestId('review-state')).toHaveText('已发布');
  // console-build (through the API): the dependency's install script yields a build request; the platform admin approves it.
  const b = buildFx;
  const e = await api(fx.admin, 'POST', '/api/admin/market/entries', { packageName: b.name, title: `构建演示（合成）${tag}`, description: '合成' });
  expect(e.status, e.text).toBe(201);
  const up = await api(fx.admin, 'POST', `/api/admin/market/entries/${e.json.entryId as string}/versions?reviewerId=${fx.admin2Id!}`, b.bytes, { type: 'application/octet-stream' });
  expect([200, 201]).toContain(up.status);
  let bm = await waitIntake(fx.admin, up.json.versionId as string);
  expect(bm.state).toBe('needs-decision');
  {
    await page.context().clearCookies();
    await login(page, fx, fx.padmin2!);
    await openConsole(page, 'package-decisions');
    await page.getByTestId('package-requests').getByRole('row', { name: new RegExp(`console-build-dep.*${esc(buildFx.depVersion)}`) }).first().getByTestId('decide-open').click();
    await page.getByLabel('理由').fill('合成依赖的空安装脚本，已逐包审阅');
    const built = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/platform/market/package-decisions');
    await page.getByTestId('decision-submit').click();
    expect((await built).status()).toBe(201);
    await expect(page.getByTestId('package-requests')).not.toContainText(buildFx.depVersion);
    expect((await api(fx.admin, 'POST', `/api/admin/market/versions/${up.json.versionId as string}/recheck`)).status).toBe(204);
    bm = await waitIntake(fx.admin, up.json.versionId as string);
  }
  expect(bm.state).toBe('pending-review');
});

test('REQ-CH-009 第 3 条 晋升：已发布版本提交到平台市场', async ({ page, fx }) => {
  await login(page, fx, fx.admin);
  await openConsole(page, `review/tenant/${state.demoVersion!}`);
  await page.getByTestId('promote').click();
  await page.getByText('中立署名').click();
  await page.getByTestId('promote-consent').check();
  const promoted = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/promote'));
  await page.getByTestId('promote-confirm').click();
  const res = await promoted;
  // This run's archive (per-run versions): always a new platform version.
  expect(res.status()).toBe(201);
  const sha = demoFx.sha256;
  await poll('platform queue', async () => (((await api(fx.root, 'GET', '/api/platform/market/versions')).json as unknown as { sha256: string }[]).some((v) => v.sha256 === sha) ? true : undefined), 120_000);
});

test('REQ-CH-009 第 4 条 已安装插件：安装者、使用中实例数、空间禁用与撤销、卸载', async ({ page, fx }) => {
  test.setTimeout(900_000);
  const meta = (await api(fx.admin, 'GET', `/api/admin/market/versions/${state.demoVersion!}`)).json.meta as { entryId: string; versionId: string };
  // The space owner installs console-demo to the space; the doctor's session starts a personal instance holding it.
  const inst = await api(fx.owner!, 'POST', '/api/market/installs', { scope: 'space', spaceId: fx.spaceId!, source: 'tenant', entryId: meta.entryId, versionId: meta.versionId });
  expect(inst.status, inst.text).toBe(201);
  state.installId = inst.json.installId as string;
  const s = await api(fx.doctor, 'POST', '/api/sessions', { spaceId: fx.spaceId!, purpose: 'clinical' });
  expect(s.status, s.text).toBe(201);
  await login(page, fx, fx.admin);
  await openConsole(page, 'installs');
  const row = page.getByTestId('installs-space').getByRole('row', { name: /console-demo/ });
  await expect(row).toContainText(fx.owner!.displayName);
  await poll('instances in use', async () => {
    await page.reload();
    const n = Number(await page.getByTestId('installs-space').getByRole('row', { name: /console-demo/ }).getByTestId('in-use').textContent());
    return n >= 1 ? n : undefined;
  }, 400_000);
  await expect(row.getByTestId('install-update')).toBeDisabled();
  // Docs review D2 item 4: a second version of the entry (same dependency triple, already exempted) makes the update
  // available; the update is previewed, then applied.
  const v2 = runFixture('console-demo', 'console-dep', { depVersion: demoFx.depVersion });
  const up2 = await api(fx.admin, 'POST', `/api/admin/market/entries/${meta.entryId}/versions?reviewerId=${fx.admin2Id!}`, v2.bytes, { type: 'application/octet-stream' });
  expect([200, 201], up2.text).toContain(up2.status);
  expect((await waitIntake(fx.admin, up2.json.versionId as string)).state).toBe('pending-review');
  expect((await api(readFixture().admin2, 'POST', `/api/admin/market/versions/${up2.json.versionId as string}/decision`, { decision: 'approve', archiveSha256: v2.sha256 })).status).toBe(204);
  await page.reload();
  const upd = page.getByTestId('installs-space').getByRole('row', { name: /console-demo/ }).getByTestId('install-update');
  await expect(upd).toBeEnabled();
  await expect(upd).toContainText(v2.version);
  await upd.click();
  await page.getByRole('dialog', { name: '更新版本' }).getByRole('button', { name: cjk('预览影响') }).click();
  await expect(page.getByTestId('impact-text')).toBeVisible();
  await page.getByTestId('impact-confirm').click();
  await expect(page.getByTestId('installs-space').getByRole('row', { name: /console-demo/ })).toContainText(v2.version);
  // Space disable (previewed), then undo it (previewed).
  await row.getByTestId('install-disable').click();
  await page.getByRole('dialog').getByRole('button', { name: cjk('预览影响') }).click();
  await expect(page.getByTestId('impact-text')).toBeVisible();
  await page.getByTestId('impact-confirm').click();
  await page.getByRole('tab', { name: '空间禁用' }).click();
  await page.getByTestId('installs-disables').getByRole('row', { name: /console-demo/ }).getByTestId('disable-undo').click();
  await page.getByTestId('impact-confirm').click();
  await expect(page.getByTestId('installs-disables')).not.toContainText('console-demo');
  // Uninstall (previewed).
  await page.getByRole('tab', { name: '安装' }).click();
  await page.getByTestId('installs-space').getByRole('row', { name: /console-demo/ }).getByTestId('install-remove').click();
  await page.getByTestId('impact-confirm').click();
  await expect(page.getByTestId('installs-space')).not.toContainText('console-demo');
});

test('REQ-CH-009 第 5 条 数据插件：确认工具只能收紧、启用的空间；允许清单新增与删除', async ({ page, fx, baseURL }) => {
  test.setTimeout(600_000);
  // The data runner of the development stack is pinned to the demo tenant: the data plugin pages run there.
  const env = ensureEnv(ENV_PATH);
  const demo = { tenantCode: env.DEMO_TENANT_CODE ?? 'demo-hospital', admin: { login: 'admin', password: env.DEMO_ADMIN_PASSWORD!, displayName: '' } };
  const { caller, ensureConfigured, ensureInstalled } = await import('../../tools/stack/src/data-plugin-checks.ts');
  const auth = await fetch(`${baseURL!}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: demo.tenantCode, login: 'admin', password: demo.admin.password }) });
  const admin = caller(baseURL!, auth.headers.getSetCookie().find((c) => c.startsWith('guling_session='))!.split(';')[0]!);
  const tenantId = ((await (await admin('GET', '/api/me')).json()) as { tenantId: string }).tenantId;
  const { installId } = await ensureInstalled(baseURL!, env, admin);
  await ensureConfigured(admin, tenantId, installId);
  // Security review (Info): the demo admin's password is never typed into the (traced) page.
  await demoAdminPage(page, baseURL!);
  await openConsole(page, 'data-plugins');
  await page.getByTestId('data-plugins').getByRole('row').nth(1).click();
  await expect(page.getByTestId('data-plugin-detail')).toBeVisible();
  // A pending tool (the L3 export tool stays pending after the smoke configuration): only tightening choices, then the
  // tool is actually confirmed through the form (docs review D2 item 5). The smoke configuration never confirms it, so this
  // branch runs on the first run on a stack; later runs find it confirmed (a personal instance still never gets L3 data).
  const pending = page.getByTestId('data-tools').getByRole('row', { name: /export_cohort/ });
  if ((await pending.textContent())?.includes('待确认')) {
    await pending.getByRole('button', { name: /展开|Expand/ }).click().catch(() => pending.locator('.ant-table-row-expand-icon').click());
    await page.getByTestId('confirm-level').click();
    await expect(page.locator('.ant-select-dropdown').last()).not.toContainText('L2');
    await page.keyboard.press('Escape');
    const confirmed = page.waitForResponse((r) => r.request().method() === 'PUT' && /\/tools\/[^/]+\/export_cohort$/.test(new URL(r.url()).pathname));
    await page.getByTestId('confirm-submit').click();
    expect((await confirmed).status()).toBeLessThan(300);
    await expect(page.getByTestId('data-tools').getByRole('row', { name: /export_cohort/ })).toContainText('已确认');
  } else {
    await expect(pending).toContainText('已确认');
  }
  await expect(page.getByTestId('data-spaces')).toBeVisible();
  // The platform admin adds and deletes an allowlist entry for this run's tenant (its chain gets `data-allowlist.changed`).
  await page.context().clearCookies();
  await login(page, fx, fx.root);
  await openConsole(page, 'allowlist');
  await page.getByTestId('allowlist-tenant').click();
  await page.keyboard.type(fx.tenantCode);
  await page.locator('.ant-select-dropdown').last().getByText(new RegExp(`（${fx.tenantCode}）`)).click();
  await page.getByLabel('CIDR').fill('10.199.0.7/32');
  await page.getByLabel('端口').fill('5432');
  await page.getByTestId('allowlist-add').click();
  await expect(page.getByTestId('allowlist')).toContainText('10.199.0.7/32');
  await page.getByTestId('allowlist').getByRole('row', { name: /10\.199\.0\.7/ }).getByTestId('allowlist-delete').click();
  await expect(page.getByText('不再被覆盖的数据源将立即停用，绑定它的数据沙箱停止。确定删除？')).toBeVisible();
  await confirmDialog(page);
  await expect(page.getByTestId('allowlist')).not.toContainText('10.199.0.7/32');
});

test('REQ-CH-009 第 6 条 个人实例与名额：成员的实例与名额摘要，停止实例', async ({ page, fx }) => {
  test.setTimeout(400_000);
  await login(page, fx, fx.admin);
  await openConsole(page, 'instances');
  await expect(page.getByTestId('quota-summary')).toContainText('超出名额时直接拒绝，不排队。');
  const row = page.getByTestId('personal-instances').getByRole('row', { name: new RegExp(fx.doctor.displayName) }).filter({ hasText: '就绪' }).first();
  await expect(row).toBeVisible({ timeout: 300_000 });
  await row.getByTestId('instance-stop').click();
  await confirmDialog(page);
  const doctorId = ((await api(fx.admin, 'GET', '/api/admin/members')).json as unknown as { id: string; login: string }[]).find((m) => m.login === fx.doctor.login)!.id;
  await poll('instance stopped', async () => {
    const list = ((await api(fx.admin, 'GET', '/api/admin/instances')).json.instances ?? []) as { memberId?: string | null; status: string; instanceClass?: string }[];
    return list.some((i) => i.instanceClass === 'personal' && i.memberId === doctorId && i.status === 'ready') ? undefined : true;
  }, 120_000);
});

test('REQ-CH-009 第 6 条 平台管理员（无租户角色）只看到平台区与审计，租户治理接口 403', async ({ page, fx }) => {
  // Spec 048 (D4): a platform role never implies a tenant role. e2e-padmin2 has the platform flag and no tenant role.
  await login(page, fx, fx.padmin2!);
  await page.goto('/#/console');
  await expect(page.getByTestId('console-page')).toBeVisible();
  const menu = page.getByRole('menu', { name: '管理菜单' });
  await expect(menu.getByRole('menuitem', { name: '租户', exact: true })).toHaveClass(/selected/);
  for (const label of ['权限说明', '审计', '平台市场审核', '包决定']) await expect(menu.getByRole('menuitem', { name: label })).toBeVisible();
  for (const label of ['成员', '个人实例与名额', '模型目录', '租户设置']) await expect(menu.getByRole('menuitem', { name: label, exact: true })).toHaveCount(0);
  for (const route of ['instances', 'members']) {
    await openConsole(page, route);
    await expect(page.getByText('您没有该页面的权限')).toBeVisible();
  }
  for (const path of ['/api/admin/members', '/api/admin/instances', '/api/admin/kernels']) expect((await api(fx.padmin2!, 'GET', path)).status, path).toBe(403);
});

test('REQ-CH-009 第 7 条 审计：按插件、市场、数据插件与实例类别筛选', async ({ page, fx }) => {
  await login(page, fx, fx.auditor);
  await openConsole(page, 'audit');
  const expectations: [string, RegExp][] = [['插件', /market\.install-/], ['市场', /market\.(version-decided|package-decision|platform-opened)/], ['数据插件', /data-allowlist\.changed/], ['实例', /instance\.stopped/]];
  for (const [label, type] of expectations) {
    await page.getByTestId('audit-category').click();
    await page.locator('.ant-select-dropdown').last().getByText(label, { exact: true }).click();
    await page.getByRole('button', { name: cjk('查询') }).click();
    await expect(page.locator('table').first()).toContainText(type);
  }
});
