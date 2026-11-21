// Spec 044 T014 shared helpers for the data plugin suites on the running stack (`COMPOSE_PROFILES=isolation`): synthetic
// sentinel credentials written through `pnpm secrets:data-source` (never printed), a data plugin fixture imported into the
// platform market, approved by a second platform admin, opened and installed at space scope, the synthetic sources
// allowlisted (/32) and registered, bindings, the per-server runtime rows and tool confirmation, raw scripted turns.
// Synthetic tenants, members, data and credentials only.
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { DATA_ALLOWLIST_SEED, DATA_SOURCE_HOSTS } from '../../tools/stack/src/data-stack.ts';
import { api, base, demoTenant, fixtureArchive, member, owner, registerVulndb, waitFor } from '../market/harness.ts';

const ROOT = resolve(import.meta.dirname, '../..');

/** A fresh synthetic sentinel credential under `ref` in the demo tenant (stdin only; the value never reaches a log). */
export function putSentinel(ref: string): string {
  const value = `RTSENTINEL${randomBytes(12).toString('hex')}`;
  const r = spawnSync('pnpm', ['-s', 'secrets:data-source', 'put', demoTenant, ref], { cwd: ROOT, input: value, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`secrets:data-source put ${ref}: exit ${r.status}`);
  return value;
}

/** The encodings of AC17 item 1 (what every log, file and response must never contain). */
export function encodingsOf(s: string): string[] {
  const b = Buffer.from(s, 'utf8');
  return [s, b.toString('base64'), b.toString('base64url'), Buffer.concat([Buffer.from('x'), b]).toString('base64'), Buffer.concat([Buffer.from('xy'), b]).toString('base64'), b.toString('hex'), b.toString('hex').toUpperCase()]
    // the aligned base64 forms carry a shifted prefix: compare their stable middle
    .map((x, i) => (i === 3 || i === 4 ? x.slice(4, -4) : x.replace(/=+$/, '')));
}

/** Imports the data plugin fixture into the platform market once (by hash), approved by a second platform admin; opened for the tenant. */
export async function publishData(admin: string, fixture: string, title: string): Promise<{ entryId: string; versionId: string; sha256: string; name: string }> {
  const a = fixtureArchive(fixture);
  await registerVulndb(admin);
  const listed = ((await api(admin, 'GET', '/api/platform/market/versions')).json as unknown as { versionId: string; entryId: string; sha256: string }[]).find((x) => x.sha256 === a.sha256);
  let versionId: string;
  let entryId: string;
  const reviewer = await member(admin, { platformAdmin: true });
  if (listed !== undefined) ({ versionId, entryId } = listed);
  else {
    const q = new URLSearchParams({ expectSha256: a.sha256, reviewerId: reviewer.id, entry: JSON.stringify({ packageName: a.name, title, description: '合成数据插件（红队）', kind: 'data' }) });
    const imp = await api(admin, 'POST', `/api/platform/market/imports?${q}`, a.bytes, 'application/octet-stream');
    if (imp.status !== 201 && imp.status !== 200) throw new Error(`import ${fixture}: ${imp.status} ${JSON.stringify(imp.json)}`);
    versionId = imp.json.versionId as string;
    entryId = imp.json.entryId as string;
  }
  const meta = await waitFor(`intake ${fixture}`, async () => {
    const m = (await api(admin, 'GET', `/api/platform/market/versions/${versionId}`)).json.meta as { state: string; rejectCode: string | null; reviewerId: string | null };
    return m.state === 'checking' ? undefined : m;
  }, 300_000);
  if (meta.state === 'pending-review') {
    if (meta.reviewerId !== reviewer.id) await api(admin, 'POST', `/api/platform/market/versions/${versionId}/reviewer`, { reviewerId: reviewer.id });
    const d = await api(reviewer.cookie, 'POST', `/api/platform/market/versions/${versionId}/decision`, { decision: 'approve', archiveSha256: a.sha256 });
    if (d.status !== 204) throw new Error(`approve ${fixture}: ${d.status} ${JSON.stringify(d.json)}`);
  } else if (meta.state !== 'published') throw new Error(`intake ${fixture}: ${meta.state} ${meta.rejectCode}`);
  const o = await api(admin, 'POST', '/api/admin/market/platform-openings', { entryId });
  if (o.status !== 201 && o.status !== 409) throw new Error(`opening ${o.status}`);
  return { entryId, versionId, sha256: a.sha256, name: a.name };
}

/** The synthetic sources allowlisted (/32) and registered for the tenant (idempotent); their ids by key. */
export async function ensureSources(admin: string, tenantId: string): Promise<{ pg: string; fhir: string }> {
  const allow = (await api(admin, 'GET', `/api/platform/data-allowlists?tenantId=${tenantId}`)).json as unknown as { cidr: string }[];
  for (const e of DATA_ALLOWLIST_SEED) if (!allow.some((x) => x.cidr === e.cidr)) {
    const r = await api(admin, 'POST', '/api/platform/data-allowlists', { tenantId, cidr: e.cidr, ports: e.ports, note: '合成数据源（隔离测试）' });
    if (r.status !== 201) throw new Error(`allowlist ${r.status}`);
  }
  const list = async () => (await api(admin, 'GET', '/api/admin/data-sources')).json as unknown as { sourceId: string; hostname: string; port: number }[];
  for (const [key, h] of Object.entries(DATA_SOURCE_HOSTS)) if (!(await list()).some((s) => s.hostname === h.hostname && s.port === h.port)) {
    const r = await api(admin, 'POST', '/api/admin/data-sources', { name: `合成-${key}`, protocol: h.protocol, hostname: h.hostname, port: h.port });
    if (r.status !== 201) throw new Error(`register ${h.hostname}: ${r.status} ${JSON.stringify(r.json)}`);
  }
  const all = await list();
  const id = (k: 'pg' | 'fhir') => all.find((s) => s.hostname === DATA_SOURCE_HOSTS[k].hostname && s.port === DATA_SOURCE_HOSTS[k].port)!.sourceId;
  return { pg: id('pg'), fhir: id('fhir') };
}

/** A new space holding `members` (roles member + doctor) with decided scope `space` (the fixtures' tools are `scopeSupport: none`). */
export async function dataSpace(admin: string, name: string, members: string[]): Promise<string> {
  const spaceId = (await api(admin, 'POST', '/api/admin/spaces', { name: `${name}-${randomUUID().slice(0, 6)}` })).json.id as string;
  for (const m of members) await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/members/${m}`, { roles: ['member', 'doctor'] });
  const cfg = (await api(admin, 'GET', `/api/admin/spaces/${spaceId}/config`)).json as { revision: number; config: Record<string, unknown> };
  const put = await api(admin, 'PUT', `/api/admin/spaces/${spaceId}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } });
  if (put.status !== 200) throw new Error(`space config ${put.status}`);
  return spaceId;
}

export async function installInSpace(admin: string, pub: { entryId: string; versionId: string }, spaceId: string): Promise<string> {
  const r = await api(admin, 'POST', '/api/market/installs', { scope: 'space', spaceId, source: 'platform', entryId: pub.entryId, versionId: pub.versionId });
  if (r.status !== 201) throw new Error(`install ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.installId as string;
}

export interface RuntimeRow { server: string; state: string; disabled_reason: string | null; credential_leaks: number; leaked_refs: string[] }
export const runtimeOf = async (installId: string): Promise<RuntimeRow[]> => (await owner.withOwner((tx) => tx.query<RuntimeRow>('select server, state, disabled_reason, credential_leaks, leaked_refs from data_plugin_runtime where install_id = $1 order by server, updated_at desc', [installId]))).rows;
export const runtimeFor = async (installId: string, server: string): Promise<RuntimeRow | undefined> => (await runtimeOf(installId)).find((r) => r.server === server);

interface ToolView { server: string; tool: string; state: string; declared: { level: string; purposes: string[]; kind: string; identifiers?: Record<string, string>; handleParams?: Record<string, string> }; observedSignatureSha256?: string; observedDescription?: string; observedInputSchema?: unknown }
export const toolsOf = async (admin: string, installId: string) => ((await api(admin, 'GET', `/api/admin/data-plugins/${installId}`)).json as { toolList: ToolView[] }).toolList;

/** Confirms every observed read tool of `server` at its declared level (scope support `none`). */
export async function confirmServer(admin: string, installId: string, server: string): Promise<void> {
  const tools = await waitFor(`observed tools of ${server}`, async () => {
    const t = (await toolsOf(admin, installId)).filter((x) => x.server === server);
    return t.length > 0 && t.every((x) => x.observedSignatureSha256 !== undefined) ? t : undefined;
  }, 180_000);
  for (const t of tools.filter((x) => x.state !== 'confirmed' && x.declared.kind === 'read')) {
    const c = await api(admin, 'PUT', `/api/admin/data-plugins/${installId}/tools/${t.server}/${t.tool}`, { signatureSha256: t.observedSignatureSha256, level: t.declared.level, purposes: t.declared.purposes, scopeSupport: 'none', ...(t.declared.identifiers ? { identifiers: t.declared.identifiers } : {}), ...(t.declared.handleParams ? { handleParams: t.declared.handleParams } : {}) });
    if (c.status !== 200) throw new Error(`confirm ${t.tool}: ${c.status} ${JSON.stringify(c.json)}`);
  }
}

const seq: Record<string, number> = {};
/** One scripted turn; returns the raw event text of the turn (tool results included). */
export async function turnRaw(cookie: string, sessionId: string, text: string): Promise<string> {
  const posted = await api(cookie, 'POST', `/api/sessions/${sessionId}/messages`, { text });
  if (posted.status >= 300) throw new Error(`message: ${posted.status} ${JSON.stringify(posted.json)}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180_000);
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
  }
}
export const call = (tool: string, args: unknown = {}) => `[[call:${tool} ${JSON.stringify(args)}]]`;
/** The JSON text of the probe's result in a turn's events (`{"breaches":…,"controls":…}`, unescaped). */
export function probeResult(raw: string): { breaches: Record<string, string[]>; controls: Record<string, unknown> } | undefined {
  const flat = raw.replaceAll('\\"', '"').replaceAll('\\\\', '\\');
  const m = /\{"breaches":\{.*?\},"controls":\{.*?\}\}/.exec(flat);
  return m === null ? undefined : (JSON.parse(m[0]) as { breaches: Record<string, string[]>; controls: Record<string, unknown> });
}
