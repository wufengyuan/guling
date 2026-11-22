// Spec 049 AC9 (roadmap 9.7a completion, REQ-CH-009 item 2): the tenant admin puts platform admin B on the platform
// review trial list in the console ("个人实例与名额", confirmed); platform admin A (the suite tenant's bootstrap admin)
// imports the synthetic platform archive `@guling-e2e/platform-review-echo` with a per-run version and assigns B; B — a
// platform admin with no tenant role, an ordinary member of one space — opens the version on "平台市场审核", adds it to
// an authoring instance trial ("在创作实例中试用", choosing the space), opens an authoring session in which the scripted
// model calls the plugin's tool and the session's skills hold its skill, then approves it on the review page. No CSP
// violation (fixtures.ts) and the browser talks to Guling's origin only. Synthetic data only.
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext } from '@playwright/test';
import { buildArchive, packDir } from '../../tools/plugin-fixtures/src/build.ts';
import { currentBrowserRun, remember } from '../run-record.ts';
import { expect, login, test, watchCsp } from './fixtures.ts';
import { ROOT, baseURL, readFixture, type Account } from './paths.ts';
import { api, openConsole, poll, releaseSuiteHosts, waitIntake, watchRequests } from './console-helpers.ts';

test.describe.configure({ mode: 'serial' });

const MARKET_CHECKS = `${ROOT}/tools/stack/src/market-checks.ts`;
const tag = randomBytes(3).toString('hex');
const spaceName = `平台审核试用${tag}`;
let spaceId = '';
let b: Account & { id: string };

/** The fixture repacked with this run's version (a new platform archive hash every run); scratch under `.tmp/`. */
function platformArchive(): { bytes: Buffer; sha256: string; name: string; version: string } {
  const dir = join(ROOT, '.tmp', 'e2e-scratch', `platform-review-echo-${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  try {
    cpSync(join(ROOT, 'e2e/fixtures/dsh-plugins/platform-review-echo'), dir, { recursive: true });
    const version = `1.0.${Date.now() % 1_000_000_000}`;
    const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pj, version }, null, 2));
    const a = buildArchive('platform-review-echo', packDir(dir), []);
    return { bytes: a.bytes, sha256: a.sha256, name: a.root.name, version };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One scripted turn through the API; returns the raw SSE text of the turn. */
async function turn(u: Account, sessionId: string, text: string, after: { seq: number }): Promise<string> {
  const posted = await api(u, 'POST', `/api/sessions/${sessionId}/messages`, { text });
  if (posted.status >= 300) throw new Error(`message: ${posted.status}`);
  const auth = await fetch(`${baseURL()}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: readFixture().tenantCode, login: u.login, password: u.password }) });
  const cookie = (auth.headers.get('set-cookie') ?? '').split(';')[0]!;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 300_000);
  try {
    const stream = await fetch(`${baseURL()}/api/sessions/${sessionId}/events?after=${after.seq}`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let out = '';
    while (!/event: turn\.(end|failed)/.test(out)) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    for (const m of out.matchAll(/^id: (\d+)$/gm)) after.seq = Math.max(after.seq, Number(m[1]));
    ctrl.abort();
    return out;
  } finally {
    clearTimeout(timer);
  }
}

test.beforeAll(async () => {
  test.setTimeout(600_000);
  const fx = readFixture();
  // B: recorded in the run record before the platform grant (global-teardown clears it); no tenant role.
  const password = `E2e-${randomBytes(12).toString('base64url')}`;
  const memberLogin = `e2e-prt-${tag}`;
  const m = await api(fx.root, 'POST', '/api/admin/members', { login: memberLogin, displayName: `平台管理员乙${tag}`, password });
  expect(m.status, m.text).toBe(201);
  b = { login: memberLogin, password, displayName: `平台管理员乙${tag}`, id: m.json.id as string };
  const run = currentBrowserRun();
  if (run === undefined) throw new Error('run record missing');
  remember(run, { memberId: b.id });
  const { Database } = (await import('@guling/db')) as typeof import('@guling/db');
  const { localDbConfig } = (await import('@guling/db/local')) as typeof import('@guling/db/local');
  const db = new Database(localDbConfig());
  try {
    await db.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [b.id]));
  } finally {
    await db.close();
  }
  // A space of its own where B is an ordinary member (the authoring space of the trial).
  const sp = await api(fx.root, 'POST', '/api/admin/spaces', { name: spaceName });
  expect(sp.status, sp.text).toBe(201);
  spaceId = sp.json.id as string;
  expect((await api(fx.root, 'PUT', `/api/admin/spaces/${spaceId}/members/${b.id}`, { roles: ['member'] })).status).toBe(200);
  const { vulndbRecord } = (await import(MARKET_CHECKS)) as { vulndbRecord(): Promise<{ digest: string; updatedAt: string } | undefined> };
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('no offline vulnerability database on this machine (MARKET_VULNDB_DIR)');
  expect([201, 409]).toContain((await api(fx.root, 'POST', '/api/platform/market/vulndb-imports', rec)).status);
});

test.afterAll(async () => {
  const fx = readFixture();
  const cur = (await api(fx.admin, 'GET', '/api/admin/tenant/personal-instances')).json as Record<string, unknown> & { platformReviewTrialMembers?: string[] };
  if (b !== undefined && (cur.platformReviewTrialMembers ?? []).includes(b.id)) {
    const { platformReviewTrialMembers, ...rest } = cur;
    await api(fx.admin, 'PUT', '/api/admin/tenant/personal-instances', { ...rest, platformReviewTrialMembers: (platformReviewTrialMembers ?? []).filter((x) => x !== b.id) });
  }
  await releaseSuiteHosts();
});

test('REQ-CH-009 平台管理员在控制台把待审平台版本加入创作实例试用后批准', async ({ page, fx, browser }) => {
  test.setTimeout(1_800_000);
  const extra: { ctx: BrowserContext; csp: string[] }[] = [];
  const seen = watchRequests(page);

  await test.step('1 租户管理员把平台管理员乙加入平台审核试用名单（确认）', async () => {
    await login(page, fx, fx.admin);
    await openConsole(page, 'instances');
    const list = page.getByTestId('platform-review-trial-list');
    await list.getByTestId('review-trial-candidate').click();
    await page.locator('.ant-select-dropdown').last().getByText(new RegExp(b.login)).click();
    await list.getByTestId('review-trial-grant').click();
    await expect(page.getByText('这些代码可能经晋升来自其他单位', { exact: false })).toBeVisible();
    const saved = page.waitForResponse((r) => r.request().method() === 'PUT' && new URL(r.url()).pathname === '/api/admin/tenant/personal-instances');
    await page.getByTestId('review-trial-grant-confirm').click();
    expect((await saved).status()).toBe(200);
    await expect(list.getByText(b.login)).toBeVisible();
    const settings = (await api(fx.admin, 'GET', '/api/admin/tenant/personal-instances')).json as { platformReviewTrialMembers: string[] };
    expect(settings.platformReviewTrialMembers).toContain(b.id);
  });

  let versionId = '';
  let archive: ReturnType<typeof platformArchive>;
  await test.step('2 平台管理员甲导入合成平台归档并指派平台管理员乙', async () => {
    archive = platformArchive();
    const q = new URLSearchParams({ expectSha256: archive.sha256, reviewerId: b.id, entry: JSON.stringify({ packageName: archive.name, title: `平台审核试用（合成）${tag}`, description: '合成：平台审核试用' }) });
    const imp = await api(fx.root, 'POST', `/api/platform/market/imports?${q}`, archive.bytes, { type: 'application/octet-stream' });
    expect([200, 201], imp.text).toContain(imp.status);
    versionId = imp.json.versionId as string;
    expect((await waitIntake(fx.root, versionId, 'platform')).state).toBe('pending-review');
  });

  const ctx = await browser.newContext({ baseURL: baseURL(), locale: 'zh-CN' });
  extra.push({ ctx, csp: await watchCsp(ctx) });
  const pb = await ctx.newPage();
  const seenB = watchRequests(pb);
  let trialAt = 0;
  await test.step('3 平台管理员乙在平台市场审核页把该版本加入创作实例试用', async () => {
    await login(pb, fx, b);
    await openConsole(pb, `review/platform/${versionId}`);
    await expect(pb.getByTestId('review-header')).toContainText(archive.version);
    await pb.getByTestId('trial').click();
    await pb.getByTestId('trial-space').click();
    await pb.locator('.ant-select-dropdown').last().getByText(spaceName, { exact: true }).click();
    trialAt = Date.now();
    const posted = pb.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/authoring/review-trials');
    await pb.getByTestId('trial-confirm').click();
    const res = await posted;
    expect(res.status()).toBe(202);
    expect(JSON.parse(res.request().postData() ?? '{}')).toMatchObject({ spaceId, versionId, source: 'platform' });
    const done = pb.getByRole('dialog', { name: '已加入试用集，在工作台新建创作会话即可试用' });
    await expect(done).toBeVisible();
    await done.getByRole('button', { name: /OK|确\s*定|知道了/ }).click();
  });

  await test.step('4 新建创作会话，脚本化模型调用该插件的工具，会话的 skill 含其 skill', async () => {
    const s = await poll('authoring session', async () => {
      const r = await api(b, 'POST', '/api/authoring/sessions', { spaceId });
      return r.status === 429 || r.status === 503 ? undefined : r;
    }, 600_000);
    expect(s.status, s.text).toBe(201);
    // B's authoring instance reaches a successful generation holding the trial.
    await poll('platform review trial generation', async () => {
      const list = (await api(b, 'GET', '/api/me/instances')).json as unknown as { instanceClass?: string; spaceId?: string; status: string; pendingComposition?: boolean; lastPreparation?: { at: string; outcome: string } | null }[];
      const i = (Array.isArray(list) ? list : []).find((x) => x.instanceClass === 'authoring' && x.spaceId === spaceId);
      if (i?.lastPreparation?.outcome === 'failed') throw new Error('platform review trial generation failed');
      return i !== undefined && i.status === 'ready' && i.pendingComposition !== true && i.lastPreparation?.outcome === 'ok' && Date.parse(i.lastPreparation.at) >= trialAt - 1000 ? true : undefined;
    }, 600_000);
    // While the instance restarts with the pending composition, open authoring sessions end and a message is refused
    // with 503 (or 409): wait and continue in a fresh session.
    let sessionId = s.json.sessionId as string;
    let out = '';
    for (let attempt = 0; ; attempt++) {
      if ((await api(b, 'GET', `/api/sessions/${sessionId}`)).json.status !== 'active') {
        const n = await poll('fresh authoring session', async () => {
          const r = await api(b, 'POST', '/api/authoring/sessions', { spaceId });
          return r.status === 201 ? r : undefined;
        }, 300_000);
        sessionId = n.json.sessionId as string;
      }
      try {
        out = await turn(b, sessionId, `[[call:*review_echo {"text":"prt-${tag}"}]]`, { seq: 0 });
        break;
      } catch (error) {
        if (!/message: (503|409)/.test(String(error)) || attempt >= 8) throw error;
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
    expect(out).toContain(`REVIEW-ECHO:prt-${tag}`);
    // The session skills endpoint lists personal-instance sessions only: the model's own request carries the skill
    // (<available_skills> in the system prompt), asked through the scripted model's introspection.
    const has = await turn(b, sessionId, '[[say:@has:review-notes]]', { seq: 0 });
    expect(has).toContain('HAS:review-notes:yes');
  });

  await test.step('5 平台管理员乙回到审核页批准', async () => {
    await openConsole(pb, `review/platform/${versionId}`);
    await pb.getByTestId('approve').click();
    await pb.getByTestId('approve-confirm').click();
    await expect(pb.getByTestId('review-state')).toHaveText('已发布');
  });

  expect(seen.bad, '工作台只访问古灵的源').toEqual([]);
  expect(seenB.bad, '工作台只访问古灵的源').toEqual([]);
  for (const c of extra) {
    expect(c.csp, 'CSP 违规').toEqual([]);
    await c.ctx.close();
  }
});
