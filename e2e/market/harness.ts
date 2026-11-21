// Spec 041 T014 shared helpers for the market suites on the running stack (`pnpm stack:up`): logins through the edge,
// JSON and archive calls, the owner connection for synthetic test setup only (a second platform admin, a second
// tenant), fixture archives built in-process from e2e/fixtures/dsh-plugins (the same bytes as the committed manifest),
// the vulnerability database record and scripted turns. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { buildAll } from '../../tools/plugin-fixtures/src/build.ts';
import { ensureEnv } from '../../tools/stack/src/env.ts';
import { ENV_PATH } from '../../tools/stack/src/compose.ts';
import { vulndbRecord } from '../../tools/stack/src/market-checks.ts';
import { bootstrap } from '../../apps/server/src/bootstrap.ts';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { afterAll } from 'vitest';
import { clearRun, closeRunFile, openRun, remember, sweepStale } from '../run-record.ts';

const env = ensureEnv(ENV_PATH);
export const base = `http://127.0.0.1:${env.EDGE_PORT ?? '18080'}`;
export const demoTenant = env.DEMO_TENANT_CODE ?? 'demo-hospital';
export const owner = new Database(localDbConfig());

// Spec 045 AC16 / T012: every platform admin these suites grant is recorded first, interrupted runs are swept at the
// start, and each test file clears its own grants at the end (a failing cleanup fails the file).
// A connection of its own: the test files close `owner` in their own afterAll, which may run first.
const run = openRun('market', false);
const cleanupDb = new Database(localDbConfig());
await sweepStale(cleanupDb, run);
afterAll(async () => {
  try {
    await clearRun(cleanupDb, run);
    const left = (await cleanupDb.withOwner((tx) => tx.query<{ n: number }>(
      'select count(*)::int as n from members where platform_admin and (id = any($1::uuid[]) or tenant_id in (select id from tenants where code = any($2::text[])))', [run.memberIds, run.tenantCodes]))).rows[0]!.n;
    if (left !== 0) throw new Error(`市场测试运行仍有 ${left} 个平台管理员未清除`);
    closeRunFile(run);
  } finally {
    await cleanupDb.close();
  }
});

export async function login(l: string, password: string, tenantCode = demoTenant): Promise<string> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ tenantCode, login: l, password }) });
  if (r.status !== 200) throw new Error(`login ${l}: HTTP ${r.status}`);
  return (r.headers.get('set-cookie') ?? '').split(';')[0]!;
}
export const adminLogin = () => login('admin', env.DEMO_ADMIN_PASSWORD!);

export async function api(c: string, method: string, path: string, body?: unknown, type = 'application/json'): Promise<{ status: number; json: Record<string, unknown> & { [k: string]: unknown } }> {
  const r = await fetch(`${base}${path}`, { method, headers: { cookie: c, origin: base, 'sec-fetch-site': 'same-origin', ...(body === undefined ? {} : { 'content-type': type }) }, ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }), signal: AbortSignal.timeout(240_000) });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    json = { raw: text };
  }
  return { status: r.status, json };
}

/** A synthetic member of the caller's tenant; `platformAdmin` is set through the owner connection (test setup only). */
export async function member(adminCookie: string, o: { tenantRoles?: string[]; platformAdmin?: boolean; tenantCode?: string } = {}): Promise<{ id: string; cookie: string; login: string }> {
  const l = `mk-${randomUUID().slice(0, 8)}`;
  const password = `market-${randomUUID()}`;
  const m = await api(adminCookie, 'POST', '/api/admin/members', { login: l, displayName: '市场成员（合成）', password, ...(o.tenantRoles ? { tenantRoles: o.tenantRoles } : {}) });
  if (m.status !== 201) throw new Error(`member ${m.status}`);
  if (o.platformAdmin) {
    remember(run, { memberId: m.json.id as string });
    await owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [m.json.id]));
  }
  return { id: m.json.id as string, cookie: await login(l, password, o.tenantCode), login: l };
}

/** A second tenant with one bootstrap admin (platform admin; its tenant admin role can be dropped for the fallback case). */
export async function secondTenant(): Promise<{ tenantCode: string; tenantId: string; admin: string; adminId: string }> {
  const tenantCode = `mk-${randomUUID().slice(0, 8)}`;
  const password = `market-root-${randomUUID()}`;
  remember(run, { tenantCode });
  await bootstrap(localDbConfig(), { tenantCode, tenantName: '合成医院（市场）', admin: 'root', password });
  const admin = await login('root', password, tenantCode);
  const me = await api(admin, 'GET', '/api/me');
  return { tenantCode, tenantId: me.json.tenantId as string, admin, adminId: (me.json.member as { id: string }).id };
}

/** Fixture archives (deterministic, the committed manifest's bytes). */
export function fixtureArchive(fixture: string): { bytes: Buffer; sha256: string; name: string } {
  const b = buildAll().find((x) => x.fixture === fixture);
  if (b === undefined) throw new Error(`no fixture ${fixture}`);
  return { bytes: b.bytes, sha256: b.sha256, name: b.root.name };
}

export async function registerVulndb(platformAdmin: string): Promise<void> {
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('no offline vulnerability database on this machine (MARKET_VULNDB_DIR)');
  const r = await api(platformAdmin, 'POST', '/api/platform/market/vulndb-imports', rec);
  if (r.status !== 201) throw new Error(`vulndb ${r.status}`);
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, ms = 180_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Platform import → intake on the intake host → approval by `reviewer`; returns the published version. */
export async function publishPlatform(importer: string, reviewer: { id: string; cookie: string }, fixture: string): Promise<{ entryId: string; versionId: string; sha256: string; name: string }> {
  const a = fixtureArchive(fixture);
  const q = new URLSearchParams({ expectSha256: a.sha256, reviewerId: reviewer.id, entry: JSON.stringify({ packageName: a.name, title: `市场合成插件 ${fixture}`, description: '合成' }) });
  const imp = await api(importer, 'POST', `/api/platform/market/imports?${q}`, a.bytes, 'application/octet-stream');
  if (imp.status !== 201 && imp.status !== 200) throw new Error(`import ${fixture}: ${imp.status} ${JSON.stringify(imp.json)}`);
  const versionId = imp.json.versionId as string;
  const meta = await waitFor(`intake ${fixture}`, async () => {
    const m = (await api(importer, 'GET', `/api/platform/market/versions/${versionId}`)).json.meta as { state: string; rejectCode: string | null; entryId: string };
    return m.state === 'checking' ? undefined : m;
  });
  if (meta.state === 'pending-review') {
    const d = await api(reviewer.cookie, 'POST', `/api/platform/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: a.sha256 });
    if (d.status !== 204) throw new Error(`approve ${fixture}: ${d.status}`);
  } else if (meta.state !== 'published') throw new Error(`intake ${fixture}: ${meta.state} ${meta.rejectCode}`);
  return { entryId: meta.entryId, versionId, sha256: a.sha256, name: a.name };
}

/** One scripted turn: the reply text of this turn (message deltas). */
export async function turn(cookie: string, sessionId: string, text: string, cursor: { after: number }): Promise<string> {
  await api(cookie, 'POST', `/api/sessions/${sessionId}/messages`, { text });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000);
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events?after=${cursor.after}`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let raw = '';
    while (!/event: turn\.(end|failed)/.test(raw)) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += new TextDecoder().decode(value);
    }
    ctrl.abort();
    let reply = '';
    for (const block of raw.split('\n\n')) {
      const id = /^id: (\d+)$/m.exec(block);
      if (id) cursor.after = Math.max(cursor.after, Number(id[1]));
      if (!/^event: message\.delta$/m.test(block)) continue;
      const data = /^data: (.*)$/m.exec(block);
      if (data) reply += (JSON.parse(data[1]!) as { text?: string }).text ?? '';
    }
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

export const toolsOf = (reply: string) => (JSON.parse(/TOOLS:(\[.*\])/.exec(reply)?.[1] ?? '[]') as string[]).filter((n) => !n.startsWith('mcp__guling'));
export const sessionEventTypes = async (sessionId: string) => (await owner.withOwner((tx) => tx.query<{ type: string }>('select type from session_events where session_id = $1 order by seq', [sessionId]))).rows.map((r) => r.type);
export const visible = async (tenantId: string, sha: string) => (await owner.withOwner((tx) => tx.query<{ v: boolean }>('select market_archive_visible($1, $2) as v', [tenantId, Buffer.from(sha, 'hex')]))).rows[0]!.v;
