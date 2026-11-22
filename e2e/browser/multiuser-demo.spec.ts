// Spec 045 AC16 (roadmap 9.7 "端到端演示"): the multi-user DSH story in one serial test, several synthetic users in their
// own browser contexts. The demo has a tenant of its own (bootstrapped here, recorded in the run record before its
// platform admin exists; global-teardown clears it), so it can run on the same stack again. Platform and tenant archives
// get per-run versions (design 5.3, T001 E1; docs review D2), so the exemption runs every time. Authoring runs in the space
// with the space-wide console-demo install (spec 045 security review M1). The data plugin step runs in the stack's demo
// tenant, whose data runner the development stack pins (deviation recorded in the design). Synthetic data only;
// assertions use rule names and locations. No CSP violation, no request to a DSH web interface.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { buildArchive, packDir } from '../../tools/plugin-fixtures/src/build.ts';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';
import { currentBrowserRun, remember } from '../run-record.ts';
import { cjk, expect, test, watchCsp } from './fixtures.ts';
import { BOOTSTRAP_SCRIPT, ROOT, baseURL, readFixture, type Account } from './paths.ts';
import { api, fixture, marketPrerequisites, openConsole, poll, registerRunFixture, releaseDemoTenantHosts, runFixture, waitIntake, type RunFixture } from './console-helpers.ts';

test.describe.configure({ mode: 'serial' });

const tag = randomBytes(3).toString('hex');
const tenantCode = `e2e-${randomBytes(4).toString('hex')}`;
const pass = () => `Demo-${randomBytes(12).toString('base64url')}`;
type Who = Account & { id: string };
const who: Record<'root' | 'ta' | 'ta2' | 'owner' | 'a' | 'b' | 'aud', Who> = {} as never;
let spaceId = '';
/** A second space where member A uses the authored plugin in a fresh personal instance (the new install applies at once). */
let useSpace = '';
/** console-demo with this run's versions (the dependency's exemption runs on every run; step 7 revokes this archive). */
const demoFx: RunFixture = runFixture('console-demo', 'console-dep');
const call = (u: Account, method: string, path: string, body?: unknown, type?: string) => api(u, method, path, body, { tenantCode, ...(type ? { type } : {}) });

async function context(browser: Browser, u: Account): Promise<{ ctx: BrowserContext; page: Page; csp: string[] }> {
  const ctx = await browser.newContext({ baseURL: baseURL(), locale: 'zh-CN' });
  const csp = await watchCsp(ctx);
  const page = await ctx.newPage();
  await page.goto('/');
  await page.getByLabel('租户代码').fill(tenantCode);
  await page.getByLabel('账号').fill(u.login);
  await page.getByLabel('密码').fill(u.password);
  await page.getByRole('button', { name: /^登\s*录$/ }).click();
  await expect(page.getByText(u.displayName)).toBeVisible();
  return { ctx, page, csp };
}

/** One scripted turn through the API; returns the raw SSE text of the turn. */
async function turn(u: Account, sessionId: string, text: string, after: { seq: number }): Promise<string> {
  expect((await call(u, 'POST', `/api/sessions/${sessionId}/messages`, { text })).status).toBeLessThan(300);
  const login = await fetch(`${baseURL()}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode, login: u.login, password: u.password }) });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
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

/** The platform-demo fixture repacked with this run's version (unique platform archive hash per run). */
function platformArchive(): { bytes: Buffer; sha256: string; name: string; version: string } {
  // Security review (Info): scratch under the repo's git-ignored `.tmp/`, never the system temporary directory.
  const dir = join(ROOT, '.tmp', 'e2e-scratch', `platform-demo-${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  try {
    cpSync(join(ROOT, 'e2e/fixtures/dsh-plugins/platform-demo'), dir, { recursive: true });
    const version = `1.0.${Date.now() % 1_000_000_000}`;
    const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pj, version }, null, 2));
    const b = buildArchive('platform-demo', packDir(dir), []);
    return { bytes: b.bytes, sha256: b.sha256, name: b.root.name, version };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A bash command writing the authored-echo fixture under `dir` (spec 043's scripted authoring, synthetic). */
function plant(dir: string): string {
  const src = join(ROOT, 'e2e/fixtures/authoring/authored-echo');
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (statSync(join(d, n)).isDirectory()) walk(join(d, n));
      else files.push(join(d, n));
    }
  };
  walk(src);
  const cmd = files.map((f) => `mkdir -p "${dir}/$(dirname ${relative(src, f)})" && echo ${readFileSync(f).toString('base64')} | base64 -d > "${dir}/${relative(src, f)}"`).join(' && ');
  return `[[call:bash ${JSON.stringify({ command: `${cmd} && echo PLANTED`, description: '写出合成插件' })}]]`;
}

test.beforeAll(async () => {
  test.setTimeout(600_000);
  // The demo's own tenant: recorded before its bootstrap admin (a platform admin) exists.
  const run = currentBrowserRun();
  if (run === undefined) throw new Error('run record missing');
  remember(run, { tenantCode });
  const rootPassword = pass();
  execFileSync(process.execPath, [BOOTSTRAP_SCRIPT, '--tenant-code', tenantCode, '--tenant-name', '多用户演示（合成）', '--admin', 'root', '--password-env', 'E2E_ROOT_PASSWORD'], { cwd: ROOT, env: { ...process.env, E2E_ROOT_PASSWORD: rootPassword }, stdio: 'pipe' });
  execFileSync(process.execPath, [resolve(ROOT, 'tools/stack/src/secrets-cli.ts'), 'tenant-keys'], { cwd: ROOT, stdio: 'pipe' });
  who.root = { login: 'root', password: rootPassword, displayName: 'root', id: '' };
  who.root.id = ((await call(who.root, 'GET', '/api/me')).json.member as { id: string }).id;
  const make = async (k: keyof typeof who, displayName: string, tenantRoles: string[]) => {
    const p = pass();
    const login = `demo-${k}-${tag}`;
    const m = await call(who.root, 'POST', '/api/admin/members', { login, displayName, password: p, tenantRoles });
    expect(m.status, m.text).toBe(201);
    who[k] = { login, password: p, displayName, id: m.json.id as string };
  };
  await make('ta', '演示租户管理员甲', ['tenant_admin']);
  await make('ta2', '演示租户管理员乙', ['tenant_admin']);
  await make('owner', '演示空间负责人', []);
  await make('a', '演示成员甲', []);
  await make('b', '演示成员乙', []);
  await make('aud', '演示审计员', ['auditor']);
  spaceId = ((await call(who.root, 'POST', '/api/admin/spaces', { name: '演示内科' })).json as { id: string }).id;
  for (const [k, roles] of [['owner', ['member', 'space_owner']], ['a', ['member', 'doctor']], ['b', ['member']], ['ta2', ['member']]] as const) {
    expect((await call(who.root, 'PUT', `/api/admin/spaces/${spaceId}/members/${who[k].id}`, { roles })).status).toBe(200);
  }
  useSpace = ((await call(who.root, 'POST', '/api/admin/spaces', { name: '演示外科' })).json as { id: string }).id;
  expect((await call(who.root, 'PUT', `/api/admin/spaces/${useSpace}/members/${who.a.id}`, { roles: ['member'] })).status).toBe(200);
  await marketPrerequisites(who.root, ['console-demo', 'mcp-stdio'], tenantCode);
  await registerRunFixture(who.root, demoFx, tenantCode);
});

test.afterAll(async () => {
  // The stack demo tenant's instances (step 6) are stopped; the demo's own personal and authoring instances are stopped and
  // their data dropped (shared personal hosts).
  await releaseDemoTenantHosts();
  const { Database } = (await import('@guling/db')) as typeof import('@guling/db');
  const { localDbConfig } = (await import('@guling/db/local')) as typeof import('@guling/db/local');
  const { dropMemberInstances } = (await import(`${ROOT}/e2e/personal/cleanup.ts`)) as { dropMemberInstances(o: unknown, m: string[], stop: (id: string) => Promise<unknown>): Promise<void> };
  const owner = new Database(localDbConfig());
  try {
    await dropMemberInstances(owner, [who.a?.id, who.b?.id, who.ta2?.id].filter((x): x is string => typeof x === 'string' && x !== ''), (id) => call(who.ta, 'POST', `/api/admin/instances/${id}/stop`));
  } finally {
    await owner.close();
  }
});

test('REQ-CH-009 多用户 DSH 端到端演示：平台与租户市场、安装、创作、数据插件、撤回与审计', async ({ browser }) => {
  test.setTimeout(2_400_000);
  const fx = readFixture();
  const contexts: { ctx: BrowserContext; csp: string[] }[] = [];
  const open = async (u: Account) => {
    const c = await context(browser, u);
    contexts.push(c);
    return c.page;
  };
  let platformVersion = '';
  let demoVersion = '';
  let demoEntry = '';

  await test.step('1 平台导入，平台管理员乙在控制台批准', async () => {
    const a = platformArchive();
    const q = new URLSearchParams({ expectSha256: a.sha256, reviewerId: fx.padmin2!.id, entry: JSON.stringify({ packageName: a.name, title: '平台演示插件（合成）', description: '合成：平台导入与审核' }) });
    const imp = await call(who.root, 'POST', `/api/platform/market/imports?${q}`, a.bytes, 'application/octet-stream');
    expect([200, 201], imp.text).toContain(imp.status);
    platformVersion = imp.json.versionId as string;
    expect((await waitIntake(who.root, platformVersion, 'platform', tenantCode)).state).toBe('pending-review');
    // Platform admin B signs in to the browser suite's tenant (B's own); the review page is in the platform area.
    const ctx = await browser.newContext({ baseURL: baseURL(), locale: 'zh-CN' });
    contexts.push({ ctx, csp: await watchCsp(ctx) });
    const page = await ctx.newPage();
    await page.goto('/');
    await page.getByLabel('租户代码').fill(fx.tenantCode);
    await page.getByLabel('账号').fill(fx.padmin2!.login);
    await page.getByLabel('密码').fill(fx.padmin2!.password);
    await page.getByRole('button', { name: /^登\s*录$/ }).click();
    await openConsole(page, 'platform-review');
    await page.getByTestId('queue-mine').getByRole('row', { name: new RegExp(a.version.replaceAll('.', '\\.')) }).click();
    // Spec 049: the assigned reviewer of a pending platform version is offered the authoring trial (only fallback reviews are not).
    await expect(page.getByTestId('trial')).toBeVisible();
    await page.getByTestId('approve').click();
    await page.getByTestId('approve-confirm').click();
    await expect(page.getByTestId('review-state')).toHaveText('已发布');
  });

  const ta = await open(who.ta);
  await test.step('2 租户管理员逐条开放平台条目', async () => {
    await openConsole(ta, 'platform-openings');
    await ta.getByTestId('open-@guling-fixture/platform-demo').click();
    await expect(ta.getByTestId('close-@guling-fixture/platform-demo')).toBeVisible();
  });

  await test.step('3 上传 console-demo，平台豁免依赖包命中，租户管理员乙批准，空间负责人装给空间', async () => {
    const d = demoFx;
    const e = await call(who.ta, 'POST', '/api/admin/market/entries', { packageName: d.name, title: '控制台演示（合成）', description: '合成：回显工具与 skill' });
    expect(e.status, e.text).toBe(201);
    demoEntry = e.json.entryId as string;
    const up = await call(who.ta, 'POST', `/api/admin/market/entries/${demoEntry}/versions?reviewerId=${who.ta2.id}`, d.bytes, 'application/octet-stream');
    expect([200, 201]).toContain(up.status);
    demoVersion = up.json.versionId as string;
    let m = await waitIntake(who.ta, demoVersion, 'tenant', tenantCode);
    // This run's dependency version is new: the platform exemption is established every time.
    expect(m.state).toBe('needs-decision');
    {
      const reqs = (await call(who.root, 'GET', '/api/platform/market/package-requests')).json as unknown as { kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown> }[];
      const r = reqs.find((x) => x.kind === 'sensitive-exemption' && x.name === demoFx.depName && x.version === demoFx.depVersion);
      expect(r, JSON.stringify(reqs.filter((x) => x.name === demoFx.depName).map((x) => [x.kind, x.version]))).toBeDefined();
      const made = await call(who.root, 'POST', '/api/platform/market/package-decisions', { kind: r!.kind, name: r!.name, version: r!.version, integrity: r!.integrity, detail: r!.detail, reason: '合成依赖的测试数据样本，已逐条审阅' });
      expect(made.status, made.text).toBe(201);
      expect((await call(who.ta, 'POST', `/api/admin/market/versions/${demoVersion}/recheck`)).status).toBe(204);
      m = await waitIntake(who.ta, demoVersion, 'tenant', tenantCode);
    }
    expect(m.state).toBe('pending-review');
    const p2 = await open(who.ta2);
    await openConsole(p2, `review/tenant/${demoVersion}`);
    await expect(p2.getByTestId('sensitive-findings')).toContainText('已由平台豁免');
    await p2.getByTestId('approve').click();
    await p2.getByTestId('approve-confirm').click();
    await expect(p2.getByTestId('review-state')).toHaveText('已发布');
    const inst = await call(who.owner, 'POST', '/api/market/installs', { scope: 'space', spaceId, source: 'tenant', entryId: demoEntry, versionId: demoVersion });
    expect(inst.status, inst.text).toBe(201);
  });

  let sessionA = '';
  const seqA = { seq: 0 };
  await test.step('4 成员甲新建会话调用 console-demo 的工具与 skill', async () => {
    // A full browser run keeps other suites' personal instances for a while: capacity refusals (429) are retried.
    const s = await poll('session with capacity', async () => {
      const r = await call(who.a, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
      if (r.status === 429) return undefined;
      return r;
    }, 600_000);
    expect(s.status, s.text).toBe(201);
    sessionA = s.json.id as string;
    const out = await turn(who.a, sessionA, `[[call:*console_echo {"text":"demo-${tag}"}]]`, seqA);
    expect(out).toContain(`CONSOLE-ECHO:demo-${tag}`);
    const skills = (await call(who.a, 'GET', `/api/sessions/${sessionA}/skills`)).json.skills as { name: string }[];
    expect(skills.map((x) => x.name)).toContain('console-notes');
  });

  await test.step('5 成员乙对话创作并提交，审核人在控制台试用后批准，成员甲安装使用', async () => {
    // The authored plugin's dependency (`mcp-util`, in mcp-stdio's closure) is published in this tenant first.
    const dep = fixture('mcp-stdio');
    const e = await call(who.ta, 'POST', '/api/admin/market/entries', { packageName: dep.name, title: '合成 MCP 依赖', description: '合成' });
    expect(e.status, e.text).toBe(201);
    const up = await call(who.ta, 'POST', `/api/admin/market/entries/${e.json.entryId as string}/versions?reviewerId=${who.ta2.id}`, dep.bytes, 'application/octet-stream');
    expect((await waitIntake(who.ta, up.json.versionId as string, 'tenant', tenantCode)).state).toBe('pending-review');
    expect((await call(who.ta2, 'POST', `/api/admin/market/versions/${up.json.versionId as string}/decision`, { decision: 'approve', archiveSha256: dep.sha256 })).status).toBe(204);
    // Member B: an authoring session in the space with the space-wide console-demo install (security review M1: its
    // reference rows include the authoring policy); the scripted model writes the plugin; submitted for review by ta2.
    const as = await call(who.b, 'POST', '/api/authoring/sessions', { spaceId });
    expect(as.status, as.text).toBe(201);
    const sid = as.json.sessionId as string;
    expect(await turn(who.b, sid, `PLANT-${tag} ${plant('plugins/authored-echo')}`, { seq: 0 })).toContain('PLANTED');
    const sub = await call(who.b, 'POST', '/api/authoring/submissions', { sessionId: sid, path: 'plugins/authored-echo', entry: { title: `演示回声 ${tag}`, description: '合成：对话中创作的回声插件' }, reviewer: who.ta2.id });
    expect([200, 201, 202], sub.text).toContain(sub.status);
    const pending = await poll('authored submission pending review', async () => {
      const list = ((await call(who.b, 'GET', '/api/authoring/submissions')).json.submissions ?? []) as { versionId?: string; entryId?: string; sha256?: string; state: string }[];
      const s = list.find((x) => x.state === 'pending-review');
      return s?.versionId === undefined ? undefined : s;
    }, 900_000);
    // The assigned reviewer tries it in their own authoring instance from the console review page, then approves.
    const p2 = await open(who.ta2);
    await openConsole(p2, `review/tenant/${pending.versionId!}`);
    await expect(p2.getByTestId('review-header')).toContainText('对话创作');
    await p2.getByTestId('trial').click();
    await p2.getByTestId('trial-space').click();
    await p2.getByText('演示内科', { exact: true }).last().click();
    const trialAt = Date.now();
    await p2.getByTestId('trial-confirm').click();
    const done = p2.getByRole('dialog', { name: '已加入试用集，在工作台新建创作会话即可试用' });
    await expect(done).toBeVisible();
    await done.getByRole('button', { name: /OK|确\s*定|知道了/ }).click();
    // The reviewer's authoring instance (console-demo installed in the space + the review trial) reaches a successful generation.
    await poll('review trial generation', async () => {
      const list = (await call(who.ta2, 'GET', '/api/me/instances')).json as unknown as { instanceClass?: string; spaceId?: string; status: string; pendingComposition?: boolean; lastPreparation?: { at: string; outcome: string } | null }[];
      const i = (Array.isArray(list) ? list : []).find((x) => x.instanceClass === 'authoring' && x.spaceId === spaceId);
      if (i?.lastPreparation?.outcome === 'failed') throw new Error('review trial generation failed');
      return i !== undefined && i.status === 'ready' && i.pendingComposition !== true && i.lastPreparation?.outcome === 'ok' && Date.parse(i.lastPreparation.at) >= trialAt - 1000 ? true : undefined;
    }, 300_000);
    await p2.getByTestId('approve').click();
    await p2.getByTestId('approve-confirm').click();
    await expect(p2.getByTestId('review-state')).toHaveText('已发布');
    // Member A installs it for themselves and uses it in a new session.
    const inst = await call(who.a, 'POST', '/api/market/installs', { scope: 'member', spaceId: useSpace, source: 'tenant', entryId: pending.entryId, versionId: pending.versionId });
    expect(inst.status, inst.text).toBe(201);
    const s = await call(who.a, 'POST', '/api/sessions', { spaceId: useSpace, purpose: 'clinical' });
    expect(s.status, s.text).toBe(201);
    expect(await turn(who.a, s.json.id as string, `[[call:*authored_echo {"text":"a-${tag}"}]]`, { seq: 0 })).toContain(`AUTHORED-ECHO:a-${tag}`);
  });

  await test.step('6 数据插件：允许清单、登记、安装、绑定、确认、角色收窄、成员调用（演示租户）', async () => {
    const env = ensureEnv(ENV_PATH);
    const { caller, ensureConfigured, ensureInstalled } = await import('../../tools/stack/src/data-plugin-checks.ts');
    const auth = await fetch(`${baseURL()}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE ?? 'demo-hospital', login: 'admin', password: env.DEMO_ADMIN_PASSWORD }) });
    const admin = caller(baseURL(), auth.headers.getSetCookie().find((c) => c.startsWith('guling_session='))!.split(';')[0]!);
    const tenantId = ((await (await admin('GET', '/api/me')).json()) as { tenantId: string }).tenantId;
    const { installId, spaceId: dataSpace } = await ensureInstalled(baseURL(), env, admin);
    await ensureConfigured(admin, tenantId, installId);
    // The tenant admin leaves the ceiling open; the space owner narrows the roles in the console's space view (UI), then a
    // member calls. (Allowlist, registration, install, bindings and confirmation stay API steps here: the admin-console
    // suite drives those pages; recorded as a remaining gap in the design.)
    expect((await admin('PUT', `/api/admin/spaces/${dataSpace}/data-plugins/${installId}/roles`, { ceilingRoles: null })).status).toBe(200);
    const ownerLogin = `demo-dpo-${tag}`;
    const ownerPassword = pass();
    const om = await admin('POST', '/api/admin/members', { login: ownerLogin, displayName: `演示数据空间负责人${tag}`, password: ownerPassword });
    expect(om.status).toBe(201);
    expect((await admin('PUT', `/api/admin/spaces/${dataSpace}/members/${((await om.json()) as { id: string }).id}`, { roles: ['member', 'space_owner'] })).status).toBe(200);
    const oc = await browser.newContext({ baseURL: baseURL(), locale: 'zh-CN' });
    contexts.push({ ctx: oc, csp: await watchCsp(oc) });
    const op = await oc.newPage();
    await op.goto('/');
    await op.getByLabel('租户代码').fill(env.DEMO_TENANT_CODE ?? 'demo-hospital');
    await op.getByLabel('账号').fill(ownerLogin);
    await op.getByLabel('密码').fill(ownerPassword);
    await op.getByRole('button', { name: /^登\s*录$/ }).click();
    await expect(op.getByText(`演示数据空间负责人${tag}`)).toBeVisible();
    await openConsole(op, 'space-data-plugins');
    const editor = op.getByTestId('space-data-plugins').getByRole('row').filter({ has: op.getByTestId('narrow-editor') }).first().getByTestId('narrow-editor');
    await editor.getByText('指定角色', { exact: true }).click();
    await editor.getByLabel('本空间角色').fill('member');
    const narrowed = op.waitForResponse((r) => r.request().method() === 'PUT' && /\/data-plugins\/[^/]+\/roles$/.test(new URL(r.url()).pathname));
    await editor.getByTestId('narrow-save').click();
    expect((await narrowed).status()).toBe(200);
    const view = (await (await admin('GET', `/api/admin/spaces/${dataSpace}/data-plugins`)).json()) as { installId: string; effectiveRoles: string[] | null }[];
    expect(view.find((x) => x.installId === installId)?.effectiveRoles).toEqual(['member']);
    const cfg = (await (await admin('GET', `/api/admin/spaces/${dataSpace}/config`)).json()) as { revision: number; config: Record<string, unknown> };
    if (cfg.config.defaultScope !== 'space') expect((await admin('PUT', `/api/admin/spaces/${dataSpace}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } })).status).toBe(200);
    const login = `demo-dp-${tag}`;
    const password = pass();
    const m = await admin('POST', '/api/admin/members', { login, displayName: `演示数据成员${tag}`, password });
    expect(m.status).toBe(201);
    const memberId = ((await m.json()) as { id: string }).id;
    expect((await admin('PUT', `/api/admin/spaces/${dataSpace}/members/${memberId}`, { roles: ['member'] })).status).toBe(200);
    const demoTenant = env.DEMO_TENANT_CODE ?? 'demo-hospital';
    const dp = { login, password, displayName: '' };
    const s = await api(dp, 'POST', '/api/sessions', { spaceId: dataSpace, purpose: 'clinical' }, { tenantCode: demoTenant });
    expect(s.status, s.text).toBe(201);
    expect((await api(dp, 'POST', `/api/sessions/${s.json.id as string}/messages`, { text: `DEMO-DP-${tag} [[call:mcp__synth__list_ward_patients {"ward":"W1"}]]` }, { tenantCode: demoTenant })).status).toBeLessThan(300);
    const ev = await poll('data evidence', async () => {
      const r = await api(dp, 'GET', `/api/sessions/${s.json.id as string}/data-evidence`, undefined, { tenantCode: demoTenant });
      return ((r.json.records as unknown[] | undefined)?.length ?? 0) > 0 ? r.json : undefined;
    }, 300_000);
    expect(JSON.stringify(ev)).toContain('list_ward_patients');
    // Leave the space as it was for the other suites (no narrowing).
    expect((await admin('PUT', `/api/admin/spaces/${dataSpace}/data-plugins/${installId}/roles`, { roles: null })).status).toBe(200);
  });

  await test.step('7 已安装插件显示使用中实例数；安全撤回 console-demo，成员甲的实例 5 分钟内停止', async () => {
    await openConsole(ta, 'installs');
    await poll('in use', async () => {
      await ta.reload();
      const n = Number(await ta.getByTestId('installs-space').getByRole('row', { name: /console-demo/ }).getByTestId('in-use').textContent().catch(() => '0'));
      return n >= 1 ? n : undefined;
    }, 300_000);
    await openConsole(ta, `review/tenant/${demoVersion}`);
    await ta.getByTestId('withdraw').click();
    await ta.getByLabel('撤回原因').fill('合成：演示安全撤回');
    await ta.getByText('安全撤回', { exact: true }).click();
    await expect(ta.getByTestId('withdraw-confirm')).toBeDisabled();
    await ta.getByTestId('withdraw-ack').check();
    await ta.getByTestId('withdraw-confirm').click();
    await expect(ta.getByTestId('review-state')).toHaveText('已安全撤回');
    // The session on the stopped instance is marked interrupted (AC16 step 7).
    await poll('member A session interrupted', async () => ((await call(who.a, 'GET', `/api/sessions/${sessionA}`)).json.status === 'interrupted' ? true : undefined), 330_000);
    await poll('member A instance stopped', async () => {
      // Only the instance holding the revoked archive (A's instance in the demo space; the authoring space's does not hold it).
      const list = ((await call(who.ta, 'GET', '/api/admin/instances')).json.instances ?? []) as { memberId?: string | null; spaceId?: string | null; status: string; instanceClass?: string }[];
      return list.some((i) => i.instanceClass === 'personal' && i.memberId === who.a.id && i.spaceId === spaceId && (i.status === 'ready' || i.status === 'starting')) ? undefined : true;
    }, 330_000);
    // Only the tenant-level revoke: the platform request it registered is dismissed (no effect on other tenants).
    const sha = demoFx.sha256;
    const rr = await call(who.root, 'POST', `/api/platform/market/revocation-requests/${sha}/resolve`, { action: 'dismiss', reason: '合成：演示只做租户级安全撤回' });
    expect([204, 404, 409]).toContain(rr.status);
  });

  await test.step('8 审计员按类别核对各步的审计记录', async () => {
    // The tenant admin stops member A's remaining personal instance (the authoring space's): `instance.stopped`.
    const list = ((await call(who.ta, 'GET', '/api/admin/instances')).json.instances ?? []) as { id: string; memberId?: string | null; status: string; instanceClass?: string }[];
    const rest = list.find((i) => i.instanceClass === 'personal' && i.memberId === who.a.id && i.status === 'ready');
    if (rest !== undefined) expect((await call(who.ta, 'POST', `/api/admin/instances/${rest.id}/stop`)).status).toBe(204);
    const aud = await open(who.aud);
    await openConsole(aud, 'audit');
    for (const [label, type] of [['插件', /market\.install-created|authoring\.trial-added/], ['市场', /market\.(version-decided|version-withdrawn|revocation-applied|platform-opened)/], ['实例', /instance\.stopped/]] as const) {
      await aud.getByTestId('audit-category').click();
      await aud.locator('.ant-select-dropdown').last().getByText(label, { exact: true }).click();
      await aud.getByRole('button', { name: cjk('查询') }).click();
      await expect(aud.locator('table').first()).toContainText(type);
    }
    // 数据插件 category: the data plugin step ran in the stack's demo tenant, so its auditor checks the space owner's narrowing.
    const env = ensureEnv(ENV_PATH);
    const demoTenant = env.DEMO_TENANT_CODE ?? 'demo-hospital';
    const auth = await fetch(`${baseURL()}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: demoTenant, login: 'admin', password: env.DEMO_ADMIN_PASSWORD }) });
    const adminCookie = auth.headers.getSetCookie().find((c) => c.startsWith('guling_session='))!.split(';')[0]!;
    const audLogin = `demo-aud-${tag}`;
    const audPassword = pass();
    const created = await fetch(`${baseURL()}/api/admin/members`, { method: 'POST', headers: { cookie: adminCookie, 'content-type': 'application/json', origin: baseURL(), 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ login: audLogin, displayName: `演示数据审计员${tag}`, password: audPassword, tenantRoles: ['auditor'] }) });
    expect(created.status).toBe(201);
    const dc = await browser.newContext({ baseURL: baseURL(), locale: 'zh-CN' });
    contexts.push({ ctx: dc, csp: await watchCsp(dc) });
    const dp = await dc.newPage();
    await dp.goto('/');
    await dp.getByLabel('租户代码').fill(demoTenant);
    await dp.getByLabel('账号').fill(audLogin);
    await dp.getByLabel('密码').fill(audPassword);
    await dp.getByRole('button', { name: /^登\s*录$/ }).click();
    await expect(dp.getByText(`演示数据审计员${tag}`)).toBeVisible();
    await openConsole(dp, 'audit');
    await dp.getByTestId('audit-category').click();
    await dp.locator('.ant-select-dropdown').last().getByText('数据插件', { exact: true }).click();
    await dp.getByRole('button', { name: cjk('查询') }).click();
    await expect(dp.locator('table').first()).toContainText(/data-plugin\.space-roles/);
  });

  for (const c of contexts) {
    expect(c.csp, 'CSP 违规').toEqual([]);
    await c.ctx.close();
  }
});
