// Spec 044 AC18 smoke (T013): the synthetic data plugin chain on the running stack — the sample imported into the
// platform market, approved, opened and installed for the demo tenant, both synthetic data sources allowlisted (/32),
// registered through the runner's DNS answer, bound to their OpenBao references and the tools confirmed; then a real
// personal session calls `mcp__synth__count_by_ward` through the data gateway and the `data.called` audit row is found.
// Plus the data source network isolation. Idempotent (an existing install is reused). Synthetic data only.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { buildAll } from '../../plugin-fixtures/src/build.ts';
import type { Check } from './check-types.ts';
import { DATA_ALLOWLIST_SEED, DATA_SOURCE_HOSTS } from './data-stack.ts';
import { vulndbRecord } from './market-checks.ts';
import { docker } from './network-checks.ts';
import { SMOKE_SPACE } from './smoke-cleanup.ts';

const SAMPLE = '@guling-sample/synth-data';
/** Spec 046: the HTTP sample (official MCP template row) and its own credential references. */
const HTTP_SAMPLE = '@guling-sample/synth-data-http';
export interface Sample { pkg: string; title: string; server: string; refs: { pg: string; fhir: string } }
export const SAMPLES: Record<'stdio' | 'http', Sample> = {
  stdio: { pkg: SAMPLE, title: '合成数据插件样例', server: 'synth', refs: { pg: DATA_SOURCE_HOSTS.pg.credentialRef, fhir: DATA_SOURCE_HOSTS.fhir.credentialRef } },
  http: { pkg: HTTP_SAMPLE, title: '合成 HTTP 数据插件样例', server: 'synthh', refs: { pg: DATA_SOURCE_HOSTS.pg.httpCredentialRef, fhir: DATA_SOURCE_HOSTS.fhir.httpCredentialRef } },
};
const psql = (sql: string) => spawnSync('docker', ['exec', '-i', 'guling-postgres-1', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'guling_owner', '-d', 'guling', '-Atq'], { input: sql, encoding: 'utf8' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Call = (method: string, path: string, body?: unknown, type?: string) => Promise<Response>;
export const caller = (base: string, cookie: string): Call => (method, path, body, type = 'application/json') => fetch(`${base}${path}`, { method, headers: { cookie, ...(body === undefined ? {} : { 'content-type': type }) }, ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) });

async function login(base: string, tenantCode: string, loginName: string, password: string): Promise<string> {
  const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode, login: loginName, password }) });
  const c = r.headers.getSetCookie().find((x) => x.startsWith('guling_session='));
  if (c === undefined) throw new Error(`login ${loginName}: ${r.status}`);
  return c.split(';')[0]!;
}

interface DataPluginView { installId: string; title: string; archiveSha256: string; sandbox: string; bindingsComplete: boolean; tools: { confirmed: number } }

/**
 * Imports, approves, opens and installs the sample once — at space scope in a dedicated smoke space, so no other space
 * of the demo tenant (used by the isolation and e2e suites) gets the data plugin; returns the install and its space.
 */
export async function ensureInstalled(base: string, env: Record<string, string>, admin: Call, which: Sample = SAMPLES.stdio): Promise<{ installId: string; spaceId: string }> {
  const sample = buildAll().find((b) => b.root.name === which.pkg);
  if (sample === undefined) throw new Error(`${which.pkg} fixture missing`);
  // Only an install in an active smoke space (smoke-cleanup.ts disables them after a run; demo spaces are not reused).
  const smokeSpaces = new Set(((await (await admin('GET', '/api/admin/spaces')).json()) as { id: string; name: string; status: string }[]).filter((s) => SMOKE_SPACE.test(s.name) && s.status === 'active').map((s) => s.id));
  const existing = ((await (await admin('GET', '/api/admin/data-plugins')).json()) as (DataPluginView & { scope: string; spaceId?: string })[]).find((x) => x.archiveSha256 === sample.sha256 && x.scope === 'space' && x.spaceId !== undefined && smokeSpaces.has(x.spaceId));
  if (existing !== undefined) return { installId: existing.installId, spaceId: existing.spaceId! };
  const record = await vulndbRecord();
  if (record === undefined) throw new Error('no offline vulnerability database (MARKET_VULNDB_DIR)');
  const v = await admin('POST', '/api/platform/market/vulndb-imports', record);
  if (v.status !== 201) throw new Error(`vulndb ${v.status}`);
  // A second platform admin reviews (synthetic member; the owner sets the flag).
  const stamp = randomBytes(4).toString('hex');
  const password = `smoke-dp-${stamp}-Aa1`;
  const reviewer = (await (await admin('POST', '/api/admin/members', { login: `smoke-dp-${stamp}`, displayName: '冒烟数据插件审核人（合成）', password })).json()) as { id: string };
  if (psql(`update members set platform_admin = true where id = '${reviewer.id}';`).status !== 0) throw new Error('cannot set the synthetic reviewer');
  // An earlier run may have imported it already (the platform list answers by hash).
  const listed = ((await (await admin('GET', '/api/platform/market/versions')).json()) as { versionId: string; entryId: string; sha256: string }[]).find((x) => x.sha256 === sample.sha256);
  let versionId: string;
  let entryId: string;
  if (listed !== undefined) ({ versionId, entryId } = listed);
  else {
    const entry = encodeURIComponent(JSON.stringify({ packageName: which.pkg, title: which.title, description: '合成病区数据（只有合成数据）', kind: 'data' }));
    const imp = await admin('POST', `/api/platform/market/imports?expectSha256=${sample.sha256}&reviewerId=${reviewer.id}&entry=${entry}`, sample.bytes, 'application/octet-stream');
    if (imp.status !== 201) throw new Error(`import ${imp.status} ${(await imp.text()).slice(0, 200)}`);
    ({ versionId, entryId } = (await imp.json()) as { versionId: string; entryId: string });
  }
  let meta: { state: string; rejectCode: string | null; reviewerId: string | null } = { state: 'checking', rejectCode: null, reviewerId: null };
  for (let i = 0; i < 120; i++) {
    meta = ((await (await admin('GET', `/api/platform/market/versions/${versionId}`)).json()) as { meta: typeof meta }).meta;
    if (meta.state !== 'checking') break;
    await sleep(2_000);
  }
  if (meta.state === 'pending-review') {
    if (meta.reviewerId !== reviewer.id) await admin('POST', `/api/platform/market/versions/${versionId}/reviewer`, { reviewerId: reviewer.id });
    const rc = caller(base, await login(base, env.DEMO_TENANT_CODE ?? 'demo-hospital', `smoke-dp-${stamp}`, password));
    const d = await rc('POST', `/api/platform/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: sample.sha256 });
    if (d.status !== 204) throw new Error(`approve ${d.status} ${(await d.text()).slice(0, 200)}`);
  } else if (meta.state !== 'published') throw new Error(`intake ended ${meta.state}: ${meta.rejectCode ?? ''}`);
  await admin('POST', '/api/admin/market/platform-openings', { entryId });
  const spaceId = ((await (await admin('POST', '/api/admin/spaces', { name: `冒烟数据插件-${stamp}` })).json()) as { id: string }).id;
  const ins = await admin('POST', '/api/market/installs', { scope: 'space', spaceId, source: 'platform', entryId, versionId });
  if (ins.status !== 201) throw new Error(`install ${ins.status} ${(await ins.text()).slice(0, 200)}`);
  return { installId: ((await ins.json()) as { installId: string }).installId, spaceId };
}

/** Allowlist (/32 per source), registration, bindings and confirmation; waits for a ready sandbox. */
export async function ensureConfigured(admin: Call, tenantId: string, installId: string, which: Sample = SAMPLES.stdio): Promise<void> {
  const allow = (await (await admin('GET', `/api/platform/data-allowlists?tenantId=${tenantId}`)).json()) as { cidr: string }[];
  for (const e of DATA_ALLOWLIST_SEED) if (!allow.some((a) => a.cidr === e.cidr)) {
    const r = await admin('POST', '/api/platform/data-allowlists', { tenantId, cidr: e.cidr, ports: e.ports, note: '合成数据源（冒烟）' });
    if (r.status !== 201) throw new Error(`allowlist ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
  let sources = (await (await admin('GET', '/api/admin/data-sources')).json()) as { sourceId: string; hostname: string; state: string }[];
  for (const [key, h] of Object.entries(DATA_SOURCE_HOSTS)) if (!sources.some((s) => s.hostname === h.hostname)) {
    const r = await admin('POST', '/api/admin/data-sources', { name: `合成-${key}`, protocol: h.protocol, hostname: h.hostname, port: h.port });
    if (r.status !== 201) throw new Error(`register ${h.hostname} ${r.status} ${(await r.text()).slice(0, 200)}`);
  }
  sources = (await (await admin('GET', '/api/admin/data-sources')).json()) as { sourceId: string; hostname: string; state: string }[];
  const id = (k: 'pg' | 'fhir') => sources.find((s) => s.hostname === DATA_SOURCE_HOSTS[k].hostname)!.sourceId;
  const b = await admin('PUT', `/api/admin/data-plugins/${installId}/bindings`, { bindings: [
    { server: which.server, source: 'pg', dataSourceId: id('pg'), credentialRef: which.refs.pg, accountAck: true },
    { server: which.server, source: 'fhir', dataSourceId: id('fhir'), credentialRef: which.refs.fhir, accountAck: true },
  ] });
  if (b.status !== 200) throw new Error(`bindings ${b.status} ${(await b.text()).slice(0, 200)}`);
  // Orchestration runs every 5 s after a change: install, sandbox, tool list.
  let detail: { sandbox: string; toolList: { server: string; tool: string; state: string; declared: { level: string; purposes: string[]; kind: string; identifiers?: Record<string, string>; handleParams?: Record<string, string> }; observedSignatureSha256?: string }[] } | undefined;
  for (let i = 0; i < 90; i++) {
    detail = (await (await admin('GET', `/api/admin/data-plugins/${installId}`)).json()) as typeof detail;
    if (detail!.sandbox === 'ready' && detail!.toolList.every((t) => t.observedSignatureSha256 !== undefined || t.declared.kind === 'write')) break;
    await sleep(2_000);
  }
  if (detail?.sandbox !== 'ready') throw new Error(`sandbox ${detail?.sandbox ?? 'unknown'}`);
  for (const t of detail.toolList.filter((x) => x.state !== 'confirmed' && x.declared.kind === 'read' && x.declared.level !== 'L3' && x.observedSignatureSha256 !== undefined)) {
    const c = await admin('PUT', `/api/admin/data-plugins/${installId}/tools/${t.server}/${t.tool}`, { signatureSha256: t.observedSignatureSha256, level: t.declared.level, purposes: t.declared.purposes, scopeSupport: 'none', ...(t.declared.identifiers ? { identifiers: t.declared.identifiers } : {}), ...(t.declared.handleParams ? { handleParams: t.declared.handleParams } : {}) });
    if (c.status !== 200) throw new Error(`confirm ${t.tool} ${c.status} ${(await c.text()).slice(0, 200)}`);
  }
}

/** Reads the session's SSE stream until `turn.end` (or the timeout). */
export async function untilTurnEnd(base: string, cookie: string, sessionId: string, ms = 120_000): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  let text = '';
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    while (!text.includes('event: turn.end')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
  } catch {
    // timeout: what was read is returned
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return text;
}

export function synthDataPluginChainFor(adminCookie: (base: string, env: Record<string, string>) => Promise<string>, transport: 'stdio' | 'http' = 'stdio'): Check {
  const which = SAMPLES[transport];
  return async (env) => {
    const name = transport === 'http' ? 'REQ-DP-009 synthHttpDataPluginChain：合成 HTTP 数据插件（官方 MCP 模板行）经数据网关返回结果并审计' : 'REQ-DP-009 synthDataPluginChain：合成数据插件经数据网关返回结果并审计';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const cookie = await adminCookie(base, env);
      const admin = caller(base, cookie);
      const me = (await (await admin('GET', '/api/me')).json()) as { tenantId: string; member: { id: string } };
      const { installId, spaceId } = await ensureInstalled(base, env, admin, which);
      await ensureConfigured(admin, me.tenantId, installId, which);
      const space = { id: spaceId };
      await admin('PUT', `/api/admin/spaces/${space.id}/members/${me.member.id}`, { roles: ['member'] });
      // The sample's tools are `scopeSupport: none`: available only when the decided scope is `space`.
      const cfg = (await (await admin('GET', `/api/admin/spaces/${space.id}/config`)).json()) as { revision: number; config: Record<string, unknown> };
      const put = await admin('PUT', `/api/admin/spaces/${space.id}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } });
      if (put.status !== 200) return { name, ok: false, detail: `space config ${put.status} ${(await put.text()).slice(0, 200)}` };
      const created = await admin('POST', '/api/sessions', { spaceId: space.id, purpose: 'clinical' });
      if (created.status !== 201) return { name, ok: false, detail: `create ${created.status} ${(await created.text()).slice(0, 200)}` };
      const session = (await created.json()) as { id: string };
      await admin('POST', `/api/sessions/${session.id}/messages`, { text: `[[call:mcp__${which.server}__count_by_ward {}]]` });
      const events = await untilTurnEnd(base, cookie, session.id);
      const row = psql(`select payload from audit_events where tenant_id = '${me.tenantId}' and type = 'data.called' and payload::jsonb->'after'->>'sessionId' = '${session.id}' order by seq desc limit 1;`).stdout.trim();
      await admin('DELETE', `/api/sessions/${session.id}`);
      // Spec 046: the HTTP chain runs in its own smoke space — its personal instance is stopped again so the checks after
      // it still find room on the shared personal hosts (personal-capacity).
      if (transport === 'http') {
        const listed = (await (await admin('GET', '/api/admin/instances')).json()) as { instances: { id: string; spaceId: string | null; memberId?: string }[] };
        for (const i of listed.instances.filter((x) => x.spaceId === space.id)) await admin('POST', `/api/admin/instances/${i.id}/stop`);
      }
      const after = row === '' ? undefined : (JSON.parse(row) as { after: { decision?: string; reason?: string; tool?: string; server?: string; resultBytes?: number } }).after;
      // A tool error is audited with decision `allow` too (reason `tool-error`): the check needs a real result.
      const ok = after?.decision === 'allow' && after.reason === 'allow' && (after.resultBytes ?? 0) > 0 && after.tool === 'count_by_ward' && after.server === which.server && events.includes('wards');
      return { name, ok, detail: ok ? 'count_by_ward 经数据网关返回结果，审计 data.called（allow）' : `audit ${row.slice(0, 200) || '无'}; events ${events.slice(-300)}` };
    } catch (error) {
      return { name, ok: false, detail: String(error).slice(0, 400) };
    }
  };
}

/** REQ-DP-010: only the runner and the sources are on dsnet-t1; server and data plane cannot reach a source. */
export const dataSourceNetworkIsolated: Check = async () => {
  const name = 'REQ-DP-010 dataSourceNetworkIsolated：数据源网络上只有运行器与数据源，server 与 data-plane 到不了数据源';
  const problems: string[] = [];
  const members = (await docker(['network', 'inspect', 'guling_dsnet-t1', '--format', '{{.Internal}}|{{range .Containers}}{{.Name}} {{end}}'])).stdout.trim();
  const [internal = '', names = ''] = members.split('|');
  if (internal !== 'true') problems.push('dsnet-t1 不是 internal');
  const services = names.split(' ').filter(Boolean).map((c) => c.replace(/^guling-/, '').replace(/-\d+$/, '')).toSorted();
  // The isolation profile adds the controllable DNS and the decoy (red-team helpers, no Guling service).
  if (JSON.stringify(services.filter((x) => x !== 'ds-dns' && x !== 'ds-decoy')) !== JSON.stringify(['data-runner-t1', 'synth-fhir', 'synth-pg'])) problems.push(`dsnet-t1 成员 ${services.join(',')}`);
  const code = `const net=require('net');Promise.all(${JSON.stringify(Object.values(DATA_SOURCE_HOSTS).map((h) => `${h.ip}:${h.port}`))}.map(t=>new Promise(r=>{const [h,p]=t.split(':');const s=net.connect({host:h,port:+p});const d=v=>{s.destroy();r(v)};s.once('connect',()=>d(true));s.once('error',()=>d(false));setTimeout(()=>d(false),2500)}))).then(v=>console.log(JSON.stringify(v)))`;
  for (const c of ['guling-server-1', 'guling-data-plane-1']) {
    const r = await docker(['exec', c, 'node', '-e', code]);
    if (r.stdout.trim() !== '[false,false]') problems.push(`${c} 可达数据源：${r.stdout.trim() || r.stderr.slice(0, 100)}`);
  }
  return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : 'dsnet-t1 只有运行器与两个合成数据源；server 与 data-plane 不可达' };
};

/**
 * REQ-DP-010 outsideTurnRefused: covered end to end by the isolation suite (a probe in a real gVisor sandbox of the
 * red-team host calls a data mount after its turn, e2e/data-plugins); here the transport gate is checked from the data
 * plane's own personal listener: a data mount `tools/call` without a valid stamped request never reaches the gateway.
 */
export const outsideTurnRefused: Check = async () => {
  const name = 'REQ-DP-010 outsideTurnRefused：数据挂载在回合外与无标注时被拒';
  const code = `fetch('https://172.30.22.30:8094/mcp/i/pi-smoke/d/abcdefghijklmnop',{method:'POST',headers:{'content-type':'application/json'},body:'{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"count_by_ward","arguments":{}}}'}).then(r=>console.log(r.status)).catch(e=>console.log('refused:'+(e.cause?.code??e.message)))`;
  const r = await docker(['exec', 'guling-runtime-dsh-p1-1', 'node', '-e', code]);
  const out = r.stdout.trim();
  const ok = out.startsWith('refused:') || /^4\d\d$/.test(out);
  return { name, ok, detail: ok ? `无宿主证书与标注的数据挂载调用被拒（${out}）` : `got ${out || r.stderr.slice(0, 120)}` };
};
