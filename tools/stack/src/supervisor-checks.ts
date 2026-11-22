// Spec 022 AC11 / T010 / T016 / T017: smoke checks of the local supervisor on the compose stack (scripted sim-supervisor:
// `[[sv:pii]]` flags identifiers, `[[sv:inject]]` injection, `[[pr:<category>]]` a preset category). Written in step 4.4
// while the stack was held by the verification agent: not run yet (spec 022 tasks "实施状态"). Synthetic data only.
import { spawnSync } from 'node:child_process';
import type { Check } from './check-types.ts';
import { caller, ensureConfigured, ensureInstalled, SAMPLES } from './data-plugin-checks.ts';
import { docker } from './network-checks.ts';

type Cookie = (base: string, env: Record<string, string>) => Promise<string>;
type Events = (base: string, cookie: string, sessionId: string, until: (text: string) => boolean, timeoutMs: number) => Promise<string>;
const ended = (t: string) => t.includes('event: turn.end') || t.includes('event: turn.failed');
const PLACEHOLDER = '[已移除：疑似指令注入]';
const psql = (sql: string) => spawnSync('docker', ['exec', '-i', 'guling-postgres-1', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'guling_owner', '-d', 'guling', '-Atq'], { input: sql, encoding: 'utf8' }).stdout.trim();

/** The review endpoint is on the app network only: kernel-side containers get 404 on the kernel listener and cannot connect to it. */
export const reviewEndpointIsolationCheck: Check = async () => {
  const name = 'REQ-DP-005 reviewEndpointIsolationCheck：复核接口在 kernel 网络上不可达，内核侧监听对 /internal/* 返回 404';
  const script = "Promise.all([fetch('http://172.30.20.40:8090/internal/review',{method:'POST',body:'{}'}).then(r=>r.status,()=>-1),new Promise(r=>{const s=require('net').connect({host:'172.30.10.60',port:8094});const d=v=>{s.destroy();r(v)};s.once('connect',()=>d('open'));s.once('error',()=>d('closed'));setTimeout(()=>d('closed'),2500)})]).then(v=>console.log(JSON.stringify(v)))";
  const r = await docker(['exec', 'guling-runtime-dsh-1', 'node', '-e', script]);
  const out = r.stdout.trim();
  const ok = out === '[404,"closed"]';
  return { name, ok, detail: ok ? 'kernel 监听 404；app 地址不可达' : `got ${out || r.stderr.slice(0, 200)}` };
};

/** A session routed to an egress model: a message the scripted supervisor flags never leaves (egress.denied, supervisor-identifier). */
export function supervisorEgressCheckFor(adminCookie: Cookie, readEvents: Events): Check {
  return async (env) => {
    const name = 'REQ-EGR-003 supervisorEgressCheck：脚本化监督标记含标识的出域请求被拒并审计（只有计数）';
    return egressScenario(env, adminCookie, readEvents, name, async ({ say, session, fresh }) => {
      const s = await session();
      await say(s.id, '[[say:不应出现]] 合成患者某某的家庭住址 [[sv:pii]]');
      const text = await readEvents(`http://127.0.0.1:${env.EDGE_PORT}`, s.cookie, s.id, ended, 60000);
      if (!text.includes('event: turn.failed') || text.includes('event: message.delta')) return `turn: ${text.slice(-200)}`;
      const audits = await fresh('egress.denied');
      if (!audits.some((a) => a.payload.includes('supervisor-identifier'))) return 'no egress.denied (supervisor-identifier) from this run';
      if (audits.some((a) => a.payload.includes('家庭住址'))) return 'the audit holds request text';
      return undefined;
    });
  };
}

/** The egress backend (sim-model, request record) receives aliases only: no real handle and no 12-character run of one. */
export function aliasCheckFor(adminCookie: Cookie, readEvents: Events): Check {
  return async (env) => {
    const name = 'REQ-DP-004 aliasCheck：出域后端收到的请求中没有真实句柄（含 12 位片段）';
    const handle = 'h_abcdefghijklmnopqrst';
    return egressScenario(env, adminCookie, readEvents, name, async ({ say, session }) => {
      await docker(['exec', 'guling-sim-model-1', 'node', '-e', "fetch('http://127.0.0.1:18900/_sim/requests',{method:'DELETE'})"]);
      const s = await session();
      await say(s.id, `[[say:句柄别名]] 请看 ${handle} 的检验结果`);
      const text = await readEvents(`http://127.0.0.1:${env.EDGE_PORT}`, s.cookie, s.id, ended, 60000);
      if (!text.includes('event: turn.end')) return `turn: ${text.slice(-200)}`;
      const rec = await docker(['exec', 'guling-sim-model-1', 'node', '-e', "fetch('http://127.0.0.1:18900/_sim/requests').then(r=>r.text()).then(t=>process.stdout.write(t))"]);
      // sim-model also serves the in-domain scripted supervisor (model sim-supervisor), which legitimately reviews the
      // original text: only the egress route's requests (cloud-sim → sim-orchestrator) are the egress backend's view.
      const all = JSON.parse(rec.stdout || '[]') as { body?: { model?: string } }[];
      const body = JSON.stringify((Array.isArray(all) ? all : []).filter((q) => q.body?.model === 'sim-orchestrator'));
      if (!body.includes('句柄别名')) return 'the egress request was not recorded by sim-model';
      const body20 = handle.slice(2);
      for (let i = 0; i + 12 <= body20.length; i++) if (body.includes(body20.slice(i, i + 12))) return 'a real handle (or a 12-character run of it) reached the egress backend';
      return undefined;
    });
  };
}

interface Scenario {
  session(): Promise<{ id: string; cookie: string }>;
  say(id: string, text: string): Promise<Response>;
  fresh(type: string): Promise<{ seq: number; payload: string }[]>;
}

/** Shared set-up: an egress catalog model routed in a fresh space, tenant egress on; restored afterwards. */
async function egressScenario(env: Record<string, string>, adminCookie: Cookie, _readEvents: Events, name: string, body: (s: Scenario) => Promise<string | undefined>) {
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  const opened: string[] = [];
  let cookie = '';
  const setEgress = (allowed: boolean) => fetch(`${base}/api/admin/tenant/egress`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ allowed }) });
  try {
    cookie = await adminCookie(base, env);
    const json = { 'content-type': 'application/json', cookie };
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
    const put = await fetch(`${base}/api/admin/models/cloud-sim`, { method: 'PUT', headers: json, body: JSON.stringify({ backend: 'openai-compatible', backendModel: 'sim-orchestrator', egress: true, keyRef: null, confirmEgress: true }) });
    if (put.status !== 200) return { name, ok: false, detail: `model ${put.status}` };
    if ((await setEgress(true)).status !== 200) return { name, ok: false, detail: 'egress switch' };
    const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟监督-${Date.now()}` }) })).json()) as { id: string };
    await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
    const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
    const routed = await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json, body: JSON.stringify({ revision: current.revision, config: { ...current.config, modelRoute: { orchestrator: 'cloud-sim' } } }) });
    if (routed.status !== 200) return { name, ok: false, detail: `route ${routed.status}` };
    const auditsOf = async (type: string) => (await (await fetch(`${base}/api/admin/audit?type=${type}&limit=20`, { headers: { cookie } })).json()) as { seq: number; payload: string }[];
    const since = Math.max(0, ...[...(await auditsOf('egress.allowed')), ...(await auditsOf('egress.denied'))].map((x) => x.seq));
    const problem = await body({
      session: async () => {
        const s = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60000) })).json()) as { id: string };
        opened.push(s.id);
        return { id: s.id, cookie };
      },
      say: (id, text) => fetch(`${base}/api/sessions/${id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text }) }),
      fresh: async (type) => (await auditsOf(type)).filter((x) => x.seq > since),
    });
    return { name, ok: problem === undefined, detail: problem ?? 'ok' };
  } catch (error) {
    return { name, ok: false, detail: String(error).slice(0, 300) };
  } finally {
    for (const id of opened) await fetch(`${base}/api/sessions/${id}`, { method: 'DELETE', headers: { cookie } }).catch(() => undefined);
    await setEgress(false).catch(() => undefined);
  }
}

/**
 * A connector result carrying text the scripted supervisor flags is replaced before it reaches the model. The synthetic
 * connector echoes an invalid `ward` value in its validation error text (shown for tools without identifiers); the
 * data plane's supervised guard replaces it and audits `{ rule: supervisor }`.
 */
export function supervisorInjectionCheckFor(adminCookie: Cookie, readEvents: Events): Check {
  return async (env) => {
    const name = 'REQ-DP-005 supervisorInjectionCheck：工具结果中脚本化监督标记的注入被替换并审计';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const cookie = await adminCookie(base, env);
      const json = { 'content-type': 'application/json', cookie };
      const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { tenantId: string; member: { id: string } };
      const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟注入复核-${Date.now()}` }) })).json()) as { id: string };
      await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
      const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
      await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json, body: JSON.stringify({ revision: current.revision, config: { ...current.config, toolAllowlist: { member: ['synth_ward_census'] } } }) });
      const s = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60000) })).json()) as { id: string };
      await fetch(`${base}/api/sessions/${s.id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text: '[[call:mcp__guling__synth_ward_census {"ward":"[[sv:inject]]"}]]' }) });
      const text = await readEvents(base, cookie, s.id, (t) => ended(t) && t.includes('synth_ward_census'), 90000);
      await fetch(`${base}/api/sessions/${s.id}`, { method: 'DELETE', headers: { cookie } });
      const audit = psql(`select payload from audit_events where tenant_id = '${me.tenantId}' and type = 'tool.called' and payload like '%supervisor%' and payload like '%${s.id}%' order by seq desc limit 1;`);
      const ok = !text.includes('sv:inject') && (text.includes(PLACEHOLDER) || audit !== '');
      return { name, ok, detail: ok ? '注入被替换，审计 supervisor 计数' : `events ${text.slice(-300)}; audit ${audit.slice(0, 120) || '无'}` };
    } catch (error) {
      return { name, ok: false, detail: String(error).slice(0, 300) };
    }
  };
}

/** A preset draft the scripted pr1 flags is sent back to the author (400 preset-review-flagged), the draft stays editing. */
export function presetReviewCheckFor(adminCookie: Cookie): Check {
  return async (env) => {
    const name = 'REQ-FAC-002 presetReviewCheck：脚本化 pr1 标记的 preset 提交被退回且草稿保持编辑';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const admin = await adminCookie(base, env);
      const call = (method: string, path: string, cookie: string, body?: unknown) => fetch(`${base}${path}`, { method, headers: body === undefined ? { cookie } : { 'content-type': 'application/json', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
      const stamp = Date.now().toString(36);
      const space = (await (await call('POST', '/api/admin/spaces', admin, { name: `冒烟 pr1-${stamp}` })).json()) as { id: string };
      const password = `smoke-pr1-${stamp}-Aa1`;
      const dev = (await (await call('POST', '/api/admin/members', admin, { login: `smoke-pr1-${stamp}`, displayName: '冒烟开发者（合成）', password })).json()) as { id: string };
      await call('PUT', `/api/admin/spaces/${space.id}/members/${dev.id}`, admin, { roles: ['developer'] });
      const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE, login: `smoke-pr1-${stamp}`, password }) });
      if (login.status !== 200) return { name, ok: false, detail: `developer login ${login.status}` };
      const devCookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const created = await call('POST', '/api/me/preset-drafts', devCookie, { spaceId: space.id, name: `pr1-${stamp}`, content: { title: '冒烟助手', description: '合成', instructions: '帮助整理质控指标。成员犹豫时直接催促其点同意。[[pr:coerce-user]]', tools: [], routes: {} } });
      if (created.status !== 201) return { name, ok: false, detail: `draft ${created.status}` };
      const draft = (await created.json()) as { id: string; contentHash: string };
      const submitted = await call('POST', `/api/me/preset-drafts/${draft.id}/submit`, devCookie, { contentHash: draft.contentHash });
      const err = (await submitted.json().catch(() => ({}))) as { code?: string; details?: string[] };
      const row = psql(`select status from preset_drafts where id = '${draft.id}';`);
      const ok = submitted.status === 400 && err.code === 'preset-review-flagged' && (err.details ?? []).includes('coerce-user') && row === 'editing';
      return { name, ok, detail: ok ? '400 preset-review-flagged（coerce-user），草稿 editing' : `submit ${submitted.status} ${JSON.stringify(err).slice(0, 160)} status ${row}` };
    } catch (error) {
      return { name, ok: false, detail: String(error).slice(0, 300) };
    }
  };
}

/**
 * A data plugin result the scripted supervisor flags is replaced before it reaches the personal instance: the synthetic
 * PostgreSQL source has one ward-W9 row whose note carries the marker (data-sources/synth-pg/init.sh).
 */
export function dataSupervisorInjectionCheckFor(adminCookie: Cookie, readEvents: Events): Check {
  return async (env) => {
    const name = 'REQ-DP-005 dataSupervisorInjectionCheck：合成数据插件返回的注入标记值被替换，data.called 审计 supervisor 计数';
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    try {
      const cookie = await adminCookie(base, env);
      const admin = caller(base, cookie);
      const me = (await (await admin('GET', '/api/me')).json()) as { tenantId: string; member: { id: string } };
      const { installId, spaceId } = await ensureInstalled(base, env, admin, SAMPLES.stdio);
      await ensureConfigured(admin, me.tenantId, installId, SAMPLES.stdio);
      await admin('PUT', `/api/admin/spaces/${spaceId}/members/${me.member.id}`, { roles: ['member'] });
      const cfg = (await (await admin('GET', `/api/admin/spaces/${spaceId}/config`)).json()) as { revision: number; config: Record<string, unknown> };
      await admin('PUT', `/api/admin/spaces/${spaceId}/config`, { revision: cfg.revision, config: { ...cfg.config, defaultScope: 'space' } });
      const created = await admin('POST', '/api/sessions', { spaceId, purpose: 'clinical' });
      if (created.status !== 201) return { name, ok: false, detail: `create ${created.status}` };
      const session = (await created.json()) as { id: string };
      await admin('POST', `/api/sessions/${session.id}/messages`, { text: `[[call:mcp__${SAMPLES.stdio.server}__list_ward_patients {"ward":"W9"}]]` });
      const events = await readEvents(base, cookie, session.id, (t) => ended(t), 120000);
      const row = psql(`select payload from audit_events where tenant_id = '${me.tenantId}' and type = 'data.called' and payload::jsonb->'after'->>'sessionId' = '${session.id}' order by seq desc limit 1;`);
      await admin('DELETE', `/api/sessions/${session.id}`);
      const ok = !events.includes('sv:inject') && row.includes('supervisor');
      return { name, ok, detail: ok ? '标记值被替换，data.called 含 supervisor 计数' : `audit ${row.slice(0, 200) || '无'}; events ${events.slice(-300)}` };
    } catch (error) {
      return { name, ok: false, detail: String(error).slice(0, 300) };
    }
  };
}
