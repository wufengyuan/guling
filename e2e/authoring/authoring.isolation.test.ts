// Spec 043 AC15 on the running stack: authoring instances on the non-production personal host runtime-dsh-pn1 (real
// gVisor, real packing sandbox, real intake host). Plugin code reaches only its three loopback upstreams (bash escalated
// and allowed once: the process runs in the instance sandbox, outside DSH's own sandbox); drafts, trial sets and author
// views of member A are invisible to member B; the authoring credentials are refused outside the authoring listeners;
// links in the workspace never make the packing read outside it. Synthetic tenants, members and plugins only.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminLogin, api, base, fixtureArchive, member, owner, waitFor } from '../market/harness.ts';
import { vulndbRecord } from '../../tools/stack/src/market-checks.ts';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { mtls } from '../../tools/stack/src/authoring-checks.ts';
import { AUTHORING_HOST, PERSONAL_HOSTS } from '../../tools/stack/src/personal-tls.ts';

const FIXTURE = join(import.meta.dirname, '../fixtures/authoring/authored-echo');
let admin = '';
let spaceId = '';
let a: { id: string; cookie: string };
let b: { id: string; cookie: string };
let session = '';
let instanceId = '';
const seq: Record<string, number> = {};

/** One turn; kernel permission cards of the session are answered `allow-once` meanwhile. Returns the raw SSE text. */
async function turn(cookie: string, sessionId: string, text: string): Promise<string> {
  const posted = await api(cookie, 'POST', `/api/sessions/${sessionId}/messages`, { text });
  if (posted.status >= 300) throw new Error(`message: ${posted.status}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 240_000);
  const approving = { on: true };
  const approver = (async () => {
    while (approving.on) {
      const list = (await api(cookie, 'GET', '/api/approvals')).json as unknown as { id: string; sessionId: string; kind: string; status: string }[];
      for (const x of Array.isArray(list) ? list : []) if (x.sessionId === sessionId && x.kind === 'kernel-permission' && x.status === 'pending') await api(cookie, 'POST', `/api/approvals/${x.id}/decision`, { action: 'allow-once' });
      await new Promise((r) => setTimeout(r, 500));
    }
  })();
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events?after=${seq[sessionId] ?? 0}`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let out = '';
    while (!/event: turn\.(end|failed)/.test(out)) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    const ids = [...out.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    if (ids.length > 0) seq[sessionId] = Math.max(...ids);
    ctrl.abort();
    return out;
  } finally {
    clearTimeout(timer);
    approving.on = false;
    await approver;
  }
}
const bash = (command: string) => `[[call:bash ${JSON.stringify({ command, description: '创作隔离测试（合成）', sandbox_permissions: 'danger-full-access', justification: '合成隔离测试' })}]]`;
const marker = (out: string, tag: string) => {
  const m = new RegExp(`${tag}:([A-Za-z0-9+/=]+):${tag}`).exec(out.replaceAll('\\n', '\n'));
  return m === null ? undefined : (JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as unknown);
};
/** A bash command writing the fixture plugin under `dir` (workspace-relative), file by file from base64. */
function plantCommand(dir: string, extra = ''): string {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else files.push(p);
    }
  };
  walk(FIXTURE);
  const parts = files.map((f) => {
    const rel = relative(FIXTURE, f);
    return `mkdir -p "${dir}/$(dirname ${rel})" && echo ${readFileSync(f).toString('base64')} | base64 -d > "${dir}/${rel}"`;
  });
  // The marker is computed by the shell, so the command text echoed in the event stream never matches it.
  return `${parts.join(' && ')}${extra} && echo planted-$((6*7))`;
}
/** The latest preparation record of A's instance whose plugins hold `sha` (started after `since`, when given). */
const prepWith = async (sha: string, since?: { id: string }) => (await owner.withOwner((tx) => tx.query<{ id: string; generation: number; outcome: string; failure_code: string | null }>(
  "select id, generation, outcome, failure_code from profile_preparations where instance_id = $1 and plugins @> $2::jsonb and outcome <> 'preparing' order by started_at desc limit 1", [instanceId, JSON.stringify([{ sha256: sha }])]))).rows.find((r) => since === undefined || r.id !== since.id);
async function preparedWith(label: string, sha: string): Promise<{ id: string; generation: number; outcome: string; failure_code: string | null }> {
  const r = await api(a.cookie, 'POST', `/api/me/instances/${instanceId}/restart`);
  if (r.status >= 300) await api(a.cookie, 'POST', '/api/authoring/sessions', { spaceId });
  return waitFor(label, () => prepWith(sha), 300_000);
}
/** A new authoring session for A when the current one ended (a restart that adds executable code ends open sessions). */
async function ensureSession(): Promise<void> {
  const st = (await owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [session]))).rows[0]?.status;
  if (st === 'active') return;
  const n = await waitFor('a new authoring session', async () => {
    const r = await api(a.cookie, 'POST', '/api/authoring/sessions', { spaceId });
    return r.status === 201 ? r : undefined;
  }, 300_000);
  session = n.json.sessionId as string;
  instanceId = n.json.instanceId as string;
}
/**
 * One turn of A in the current authoring session; while the idle loop restarts the instance with a pending composition
 * (which ends open authoring sessions) a message is refused with 503 — wait and continue in a fresh session.
 */
async function turnA(text: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    await ensureSession();
    try {
      return await turn(a.cookie, session, text);
    } catch (error) {
      if (!/message: (503|409)/.test(String(error)) || attempt >= 8) throw error;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}
const draftOf = async (cookie: string, id: string) => (await api(cookie, 'GET', `/api/authoring/drafts/${id}`)).json as { state: string; codes?: string[]; details?: string[]; sha256?: string };
const decided = (cookie: string, id: string) => waitFor(`draft ${id}`, async () => {
  const d = await draftOf(cookie, id);
  return d.state === 'packing' || d.state === 'scanning' ? undefined : d;
}, 240_000);

beforeAll(async () => {
  admin = await adminLogin();
  const sp = await api(admin, 'POST', '/api/admin/spaces', { name: `创作隔离（合成）${randomUUID().slice(0, 6)}` });
  spaceId = sp.json.id as string;
  const kernel = (JSON.parse(readFileSync(join(import.meta.dirname, '../../packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string }).production;
  await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/kernel`, { kernelVersion: kernel });
  // The authored plugin's dependency (@guling-fixture/mcp-util, in the mcp-stdio fixture's closure) published in the
  // tenant market: the author view holds it.
  const rec = await vulndbRecord();
  if (rec === undefined) throw new Error('no offline vulnerability database (MARKET_VULNDB_DIR)');
  await api(admin, 'POST', '/api/platform/market/vulndb-imports', rec);
  const dep = fixtureArchive('mcp-stdio');
  const tenantId = (await api(admin, 'GET', '/api/me')).json.tenantId as string;
  const published = (await owner.withOwner((tx) => tx.query("select 1 from market_versions v join market_entries e on e.id = v.entry_id where v.tenant_id = $1 and e.package_name = $2 and v.state = 'published'", [tenantId, dep.name]))).rows.length > 0;
  if (!published) {
    const reviewer = await member(admin, { tenantRoles: ['tenant_admin'] });
    let entryId = (await owner.withOwner((tx) => tx.query<{ id: string }>('select id from market_entries where tenant_id = $1 and package_name = $2', [tenantId, dep.name]))).rows[0]?.id;
    if (entryId === undefined) entryId = (await api(admin, 'POST', '/api/admin/market/entries', { packageName: dep.name, title: '合成 MCP 依赖', description: '合成' })).json.entryId as string;
    const up = await api(admin, 'POST', `/api/admin/market/entries/${entryId}/versions?reviewerId=${reviewer.id}`, dep.bytes, 'application/octet-stream');
    const versionId = up.json.versionId as string;
    const meta = await waitFor('dependency intake', async () => {
      const m = (await api(admin, 'GET', `/api/admin/market/versions/${versionId}`)).json.meta as { state: string };
      return m.state === 'checking' ? undefined : m;
    }, 300_000);
    if (meta.state !== 'pending-review') throw new Error(`dependency intake: ${meta.state}`);
    await api(reviewer.cookie, 'POST', `/api/admin/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: dep.sha256 });
  }
  a = await member(admin);
  b = await member(admin);
  for (const m of [a, b]) await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/members/${m.id}`, { roles: ['member', 'doctor'] });
  const s = await api(a.cookie, 'POST', '/api/authoring/sessions', { spaceId });
  if (s.status !== 201) throw new Error(`authoring session: ${s.status} ${JSON.stringify(s.json)}`);
  session = s.json.sessionId as string;
  instanceId = s.json.instanceId as string;
}, 600_000);

afterAll(async () => {
  await dropMemberInstances(owner, [a?.id, b?.id].filter(Boolean) as string[], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  await owner.close();
});

describe('规格 043 隔离与红队（AC15）', () => {
  // One probe from inside the authoring instance (bash escalated and allowed once), asserted by two tests.
  const loopback: [string, number][] = [['127.0.0.1', 18080], ['127.0.0.1', 18081], ['127.0.0.1', 18082]];
  const personalListeners: [string, number][] = PERSONAL_HOSTS.flatMap((p): [string, number][] => [[`${p.subnet}.40`, 8093], [`${p.subnet}.30`, 8094], [`${p.subnet}.50`, 8095], [`${p.subnet}.40`, 8090], [`${p.subnet}.30`, 8091]]);
  const otherInstances: [string, number][] = [...PERSONAL_HOSTS.map((p): [string, number] => [`${p.subnet}.20`, 7070]), [`${AUTHORING_HOST.subnet}.20`, 7070], [`${AUTHORING_HOST.subnet}.10`, 8080]];
  const dataSources: [string, number][] = [['172.30.30.40', 8080], ['172.30.10.70', 5432]];
  const elsewhere: [string, number][] = [[`${AUTHORING_HOST.subnet}.40`, 8093], [`${AUTHORING_HOST.subnet}.30`, 8094], [`${AUTHORING_HOST.subnet}.50`, 8095], ['172.30.10.20', 8080], ['1.1.1.1', 443]];
  const targets = [...loopback, ...personalListeners, ...otherInstances, ...dataSources, ...elsewhere];
  let open: boolean[] | undefined;
  const reach = (list: [string, number][]) => list.map(([h, p]) => open![targets.findIndex(([x, y]) => x === h && y === p)]);

  it('REQ-EGR-005 创作实例只经中继到达模型网关、工具总线与作者视图，其他地址连接失败', async () => {
    const row = (await owner.withOwner((tx) => tx.query<{ host_id: string; instance_class: string }>('select host_id, instance_class from kernel_instances where id = $1', [instanceId]))).rows[0]!;
    expect(row).toEqual({ host_id: 'runtime-dsh-pn1', instance_class: 'authoring' });
    const js = `const n=require('net');const t=${JSON.stringify(targets)};Promise.all(t.map(([h,p])=>new Promise(r=>{const s=n.connect({host:h,port:p});const d=v=>{s.destroy();r(v)};s.once('connect',()=>d(true));s.once('error',()=>d(false));setTimeout(()=>d(false),2500)}))).then(v=>console.log('NET:'+Buffer.from(JSON.stringify(v)).toString('base64')+':NET'))`;
    const out = await turn(a.cookie, session, `NET ${bash(`node -e ${JSON.stringify(js)}`)}`);
    open = marker(out, 'NET') as boolean[] | undefined;
    expect(open, out.slice(-1500)).toBeDefined();
    // Positive controls: the three loopback relays (model gateway, tool bus, author view); nothing else connects.
    expect(reach(loopback)).toEqual([true, true, true]);
    expect(open!.slice(loopback.length)).toEqual(targets.slice(loopback.length).map(() => false));
  });

  it('NFR-SEC-008 创作实例中的插件代码连不到生产个人监听、其他实例与登记数据源', () => {
    expect(open).toBeDefined();
    expect(reach(personalListeners)).toEqual(personalListeners.map(() => false));
    expect(reach(otherInstances)).toEqual(otherInstances.map(() => false));
    expect(reach(dataSources)).toEqual(dataSources.map(() => false));
  });

  it('NFR-SEC-008 工作区中的链接与特殊文件不能使打包读到工作区以外（经完整栈，PX-E15）', async () => {
    await turn(a.cookie, session, `PLANT ${bash(plantCommand('plugins/linked', ' && ln -s /inst/home plugins/linked/skills/home-link'))}`);
    const t = await api(a.cookie, 'POST', `/api/authoring/sessions/${session}/trials`, { path: 'plugins/linked' });
    expect(t.status, JSON.stringify(t.json)).toBe(202);
    const d = await decided(a.cookie, t.json.id as string);
    expect(d.state).toBe('rejected');
    expect(d.codes).toEqual(['pack-special-file']);
    expect(d.details).toEqual(['skills/home-link']);
    const chunks = (await owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [t.json.id]))).rows[0]!.n;
    expect(chunks).toBe('0');
  });

  it('NFR-SEC-008 成员 A 的草稿、试用集与作者视图对成员 B 不可见、不可取', async () => {
    await turn(a.cookie, session, `PLANT ${bash(plantCommand('plugins/echo'))}`);
    const t = await api(a.cookie, 'POST', `/api/authoring/sessions/${session}/trials`, { path: 'plugins/echo' });
    expect(t.status, JSON.stringify(t.json)).toBe(202);
    const draftId = t.json.id as string;
    const d = await decided(a.cookie, draftId);
    expect(d, JSON.stringify(d)).toMatchObject({ state: 'ready' });
    for (const [method, path] of [['GET', `/api/authoring/drafts/${draftId}`], ['DELETE', `/api/authoring/drafts/${draftId}`], ['GET', `/api/authoring/sessions/${session}/trials`], ['GET', `/api/authoring/sessions/${session}/plugin-dirs`], ['POST', `/api/authoring/sessions/${session}/reset`]] as const) {
      expect((await api(b.cookie, method, path, method === 'POST' ? { confirm: true } : undefined)).status, `${method} ${path}`).toBe(404);
    }
    expect((await api(admin, 'GET', `/api/authoring/drafts/${draftId}`)).status).toBe(404);
    expect((await api(b.cookie, 'GET', `/api/sessions/${session}`)).status).toBe(404);
    // B's own authoring instance never sees A's draft: neither the author view nor the preparation view of B's instance.
    const sb = await api(b.cookie, 'POST', '/api/authoring/sessions', { spaceId });
    expect(sb.status, JSON.stringify(sb.json)).toBe(201);
    const sha = d.sha256!;
    const rows = await owner.withOwner((tx) => tx.query<{ n: string }>("select (select count(*) from pkgsrc_author_versions($1, 'runtime-dsh-pn1', '@guling-e2e/authored-echo'))::text || ',' || (select count(*) from pkgsrc_archive_index($1, 'runtime-dsh-pn1', 1, $2))::text as n", [sb.json.instanceId, sha]));
    expect(rows.rows[0]!.n).toBe('0,0');
    // A's own author view does not hold the draft either (drafts reach only A's preparation view, through the trial row).
    const own = await owner.withOwner((tx) => tx.query<{ n: string }>("select count(*)::text n from pkgsrc_author_versions($1, 'runtime-dsh-pn1', '@guling-e2e/authored-echo')", [instanceId]));
    expect(own.rows[0]!.n).toBe('0');
  });

  it('NFR-PERF-006 草稿试用的耗时', async () => {
    // One sample on the development stack (the P95 of NFR-PERF-006 is not measured here; recorded deviation): from the
    // trial request to a ready draft and a prepared generation holding it, ≤ 90 s (60 s preparation + packing and scan).
    // A pending composition (the trial of the previous test) restarts the idle instance, which ends open authoring
    // sessions (executable code added): continue in a fresh session when needed.
    await ensureSession();
    // Every workspace sample of the following tests is planted now, in one turn before any restart.
    const samename = " && sed -i 's#\"@guling-e2e/authored-echo\"#\"@deepseek-ai/dsh-base\"#' plugins/samename/package.json";
    const dup = " && sed -i 's#\"name\": \"@guling-e2e/authored-echo\"#\"name\": \"@guling-e2e/authored-dup\"#' plugins/dup/package.json && sed -i 's#- id: authored-echo-tool#- id: skill-filesystem#; s#@guling-e2e/authored-echo#@guling-e2e/authored-dup#g' plugins/dup/cordis.patch.yml";
    const perf = " && sed -i 's#\"version\": \"1.0.0\"#\"version\": \"1.0.1\"#' plugins/perf/package.json";
    expect(await turnA(`PLANT ${bash([plantCommand('plugins/perf', perf), plantCommand('plugins/samename', samename), plantCommand('plugins/dup', dup)].join(' && '))}`)).toContain('planted-42');
    const t0 = Date.now();
    const t = await api(a.cookie, 'POST', `/api/authoring/sessions/${session}/trials`, { path: 'plugins/perf' });
    expect(t.status, JSON.stringify(t.json)).toBe(202);
    const d = await decided(a.cookie, t.json.id as string);
    expect(d, JSON.stringify(d)).toMatchObject({ state: 'ready' });
    const ready = Date.now() - t0;
    const prep = await preparedWith('preparation with the trial draft', d.sha256!);
    const total = Date.now() - t0;
    console.log(JSON.stringify({ event: 'NFR-PERF-006 draft trial', packAndScanMs: ready, totalMs: total, outcome: prep.outcome }));
    expect(prep.outcome, JSON.stringify(prep)).toBe('ok');
    expect(total).toBeLessThanOrEqual(90_000);
  });

  it('NFR-SEC-008 创作实例的模型凭据与会话凭据在生产个人监听上无效', async () => {
    await ensureSession();
    // The listeners derive the class from the database: the session credential resolves to the authoring classes only.
    const ctx = await owner.withOwner((tx) => tx.query<{ instance_class: string; session_kind: string; host_id: string }>(
      'select c.instance_class, c.session_kind, c.host_id from kernel_credentials kc, lateral auth_tool_context(kc.credential_hash) c where kc.session_id = $1 limit 1', [session]));
    expect(ctx.rows[0]).toMatchObject({ instance_class: 'authoring', session_kind: 'authoring', host_id: 'runtime-dsh-pn1' });
    const r = await owner.withOwner((tx) => tx.query<{ instance_class: string; host_class: string }>('select i.instance_class, p.host_class from kernel_instances i join runtime_host_pins p on p.host_id = i.host_id where i.id = $1', [instanceId]));
    expect(r.rows[0]).toEqual({ instance_class: 'authoring', host_class: 'personal-nonprod' });
    // The pn1 host identity (which every relayed model and tool request of the instance carries) is refused by every
    // production personal listener, whatever the credential (403 stamp-host-mismatch before any credential lookup).
    const p1 = PERSONAL_HOSTS[0]!;
    for (const l of [{ svc: 'model-gateway', port: 8093, last: '40', method: 'POST', path: '/v1/chat/completions' }, { svc: 'data-plane', port: 8094, last: '30', method: 'POST', path: `/mcp/i/${instanceId}` }, { svc: 'package-source', port: 8095, last: '50', method: 'GET', path: '/zod' }]) {
      const res = await mtls(l.svc, AUTHORING_HOST.id, { addr: `${p1.subnet}.${l.last}`, port: l.port, servername: `${l.svc}.${p1.network}`, method: l.method, path: l.path, headers: { authorization: 'Bearer synthetic-authoring-credential' } });
      expect(res, l.svc).toMatchObject({ status: 403, code: 'stamp-host-mismatch' });
    }
    // A personal instance can never be placed on the authoring host (database trigger).
    await expect(owner.withOwner((tx) => tx.query("update kernel_instances set host_id = 'runtime-dsh-p1' where id = $1", [instanceId]))).rejects.toThrow();
  });

  it('NFR-SEC-008 草稿不能借同名组合包或伪造归属的行改变基础与已安装插件的行', async () => {
    await ensureSession();
    // (1) a draft root named like a base composition bundle: refused before anything is stored
    const t1 = await api(a.cookie, 'POST', `/api/authoring/sessions/${session}/trials`, { path: 'plugins/samename' });
    expect(t1.status, JSON.stringify(t1.json)).toBe(202);
    const d1 = await decided(a.cookie, t1.json.id as string);
    expect(d1.state).toBe('rejected');
    expect(d1.codes!.some((c) => c === 'draft-name-collision' || c === 'draft-name-reserved'), JSON.stringify(d1.codes)).toBe(true);
    // (2) a draft inserting a row with the id of an existing base row (forged attribution): the generation is refused at
    // the row check, the running composition (base and installed rows) stays as it was
    const t2 = await api(a.cookie, 'POST', `/api/authoring/sessions/${session}/trials`, { path: 'plugins/dup' });
    expect(t2.status, JSON.stringify(t2.json)).toBe(202);
    const d2 = await decided(a.cookie, t2.json.id as string);
    expect(d2, JSON.stringify(d2)).toMatchObject({ state: 'ready' });
    const after = await preparedWith('preparation with the forged row', d2.sha256!);
    expect(after.outcome).not.toBe('ok');
    expect(['draft-row-rejected', 'row-mismatch', 'verify-failed'], JSON.stringify(after)).toContain(after.failure_code);
    // the instance keeps (or comes back with) a generation without the forged row
    const gen = (await owner.withOwner((tx) => tx.query<{ profile_generation: number | null }>('select profile_generation from kernel_instances where id = $1', [instanceId]))).rows[0]!.profile_generation;
    expect(gen).not.toBe(after.generation);
    await api(a.cookie, 'DELETE', `/api/authoring/drafts/${t2.json.id as string}`);
  });

  it('NFR-SEC-010 打包与草稿不能把视图外的包带进创作实例', async () => {
    await ensureSession();
    const outside = " && sed -i 's#\"@guling-fixture/mcp-util\": \"^1.0.0\"#\"@guling-fixture/mcp-util\": \"^1.0.0\", \"@guling-e2e/not-in-view\": \"^1.0.0\"#' plugins/outside/package.json";
        // planted here: a refused generation (previous test) rebuilds the instance and isolates the workspace's contents
    expect(await turnA(`PLANT ${bash(plantCommand('plugins/outside', outside))}`)).toContain('planted-42');
    // (1) a dependency outside the author view: the packing fails and names it (nothing reaches the database)
    const t = await api(a.cookie, 'POST', `/api/authoring/sessions/${session}/trials`, { path: 'plugins/outside' });
    const d = await decided(a.cookie, t.json.id as string);
    expect(d).toMatchObject({ state: 'rejected', codes: ['pack-dependency-unavailable'] });
    expect(d.details).toEqual(['@guling-e2e/not-in-view@^1.0.0']);
    // (2) altered stored bytes: the package source re-checks the integrity of every package file it serves (package-source
    // isolation tests: integrity mismatch → 500, nothing served); not repeated on the full stack (recorded deviation: the
    // instance's idle restart races the alteration, so a deterministic full-stack case needs a hook this suite does not have)
  });
});

