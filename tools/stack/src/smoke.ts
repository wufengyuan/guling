import { intakeHostIsolated, marketIntakeProbeFor, packageSourceDbProbe } from './market-checks.ts';
import { dataSourceNetworkIsolated, outsideTurnRefused, synthDataPluginChainFor } from './data-plugin-checks.ts';
import { lakeBusCheckFor, lakeHardeningCheck, lakeNetworkCheck, lakeSecretsCheck } from './lake-checks.ts';
import { authoringHostIsolated, authoringViewProbe } from './authoring-checks.ts';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { resolve as resolvePath } from 'node:path';
import pg from 'pg';
import { SSO_DEMO_USER, SSO_STRANGER_USER } from './keycloak-realm.ts';
import { archiveCheck, archiveProbeCheck, forensicCheckFor, seaweedPortsCheck } from './archive-checks.ts';
import { allContainersNoInternetCheck, docker, edgeNotRelayCheck, logsNoSecretsCheck, networkTopologyCheck } from './network-checks.ts';
import { keycloakRunning, ssoEdgeCheck, ssoLogin } from './sso-checks.ts';
import { approleBindingCheck, authMembersCheck, dataRunnerPolicyCheck, openbaoPoliciesCheck, capabilitiesCheck, modelKeyRefCheck, openbaoAuditFailClosedCheck, openbaoCheck, openbaoSealCheck, rotationCheck, seaweedGrpcMtlsCheck } from './openbao-checks.ts';

import type { Check, CheckContext, CheckResult } from './check-types.ts';
import { releasingPersonal } from './check-release.ts';
import { backfillIdentityCheck, envelopeCheck } from './envelope-checks.ts';
import { presetCheckFor } from './preset-checks.ts';
import { handleRevealCheckFor, personalRevealCheckFor } from './reveal-checks.ts';
import { executorCheckFor } from './executor-checks.ts';
import { aliasCheckFor, dataSupervisorInjectionCheckFor, presetReviewCheckFor, reviewEndpointIsolationCheck, supervisorEgressCheckFor, supervisorInjectionCheckFor } from './supervisor-checks.ts';
import { runnerLimitsCheck, runnerNetworkCheck, runtimeClassesCheck } from './plugin-checks.ts';
import { packageSourceProbe, personalHostCheck, personalHostManifest, personalNetworkProbe, pluginFixturesGuard, valkeyStampAcl } from './personal-checks.ts';

export type { Check, CheckContext, CheckResult } from './check-types.ts';

const nodeEval = (code: string) => ['node', '-e', code];

/**
 * One admin login per smoke run: every check logging in on its own would hit the per-address login limit
 * (spec 002) as the number of checks grows.
 */
let adminLogin: Promise<string> | undefined;
function adminCookie(base: string, env: Record<string, string>): Promise<string> {
  adminLogin ??= fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE, login: 'admin', password: env.DEMO_ADMIN_PASSWORD }) })
    .then((res) => (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '')
    .then(async (cookie) => {
      // Spec 039: every check opens sessions in its own space, i.e. one personal instance per check for the same member;
      // the demo tenant's member limit (3) is raised for the run, and a small data quota keeps the hosts' budgets roomy.
      await fetch(`${base}/api/admin/tenant/personal-instances`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ tenantMax: 24, memberMax: 20, idleMinutes: 30, diskQuotaMiB: 256 }) }).catch(() => undefined);
      // Instances of earlier runs still run until their idle time: stop them (data kept) so this run has host capacity.
      const listed = (await (await fetch(`${base}/api/admin/instances`, { headers: { cookie } })).json().catch(() => ({ instances: [] }))) as { instances?: { id: string; status: string; instanceClass?: string }[] };
      for (const i of (listed.instances ?? []).filter((x) => x.instanceClass === 'personal' && x.status === 'ready')) await fetch(`${base}/api/admin/instances/${i.id}/stop`, { method: 'POST', headers: { cookie } }).catch(() => undefined);
      return cookie;
    });
  return adminLogin;
}

/** Stops the demo tenant's running personal instances (data kept): the capacity release between sequential checks. */
async function stopDemoPersonal(env: Record<string, string>): Promise<void> {
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  const cookie = await adminCookie(base, env);
  const listed = (await (await fetch(`${base}/api/admin/instances`, { headers: { cookie } })).json().catch(() => ({ instances: [] }))) as { instances?: { id: string; status: string; instanceClass?: string }[] };
  for (const i of (listed.instances ?? []).filter((x) => x.instanceClass === 'personal' && x.status === 'ready')) await fetch(`${base}/api/admin/instances/${i.id}/stop`, { method: 'POST', headers: { cookie } }).catch(() => undefined);
}
const released = (c: Check): Check => releasingPersonal(c, stopDemoPersonal);

export const runtimeHealthCheck: Check = async (_env, ctx) => {
  const r = ctx.exec('runtime-dsh', nodeEval("fetch('http://127.0.0.1:7070/healthz').then(r=>r.json()).then(j=>{console.log(JSON.stringify(j));process.exit(j.ok?0:1)}).catch(()=>process.exit(1))"));
  return { name: 'runtime-dsh：健康检查', ok: r.code === 0, detail: r.stdout.trim() || `exit ${r.code}` };
};

export const runtimeNonRootCheck: Check = async (_env, ctx) => {
  const r = ctx.exec('runtime-dsh', nodeEval('console.log(process.getuid())'));
  const uid = r.stdout.trim();
  return { name: 'runtime-dsh：以非 root 运行', ok: r.code === 0 && uid !== '' && uid !== '0', detail: `uid=${uid}` };
};

/**
 * Spec 010 AC7 / R13: from the kernel network, only the data plane's MCP port answers. The server's /api (by name —
 * which resolves to its kernel address — and by its app address) and the data plane's internal API must not.
 */
const blocked = (r: { code: number }) => r.code === 3;
const ended = (t: string) => t.includes('event: turn.end') || t.includes('event: turn.failed');
const turns = (t: string) => t.split('turn.end').length - 1;
const unreachable = (v: unknown) => ['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'timeout'].includes(String(v));

export const kernelNetworkCheck: Check = async (_env, ctx) => {
  const name = 'kernel 网络：只能访问 data-plane 工具端口与模型网关，访问不到 server、内部接口与 sim-model';
  const probe = (url: string, method = 'GET') =>
    ctx.exec('runtime-dsh', nodeEval(`fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},signal:AbortSignal.timeout(3000)${method === 'POST' ? ",headers:{'content-type':'application/json'},body:'{}'" : ''}}).then(r=>{console.log('http:'+r.status);process.exit(0)}).catch(e=>{console.log('blocked:'+(e.cause?.code??e.name));process.exit(3)})`));
  const results = {
    serverByName: probe('http://server:8080/healthz'),
    serverApp: probe('http://172.30.10.20:8080/healthz'),
    serverInternal: probe('http://172.30.10.20:8081/healthz'),
    dataPlaneInternal: probe('http://172.30.10.30:8092/healthz'),
    connector: probe('http://172.30.30.40:9101/healthz'),
    simModel: probe('http://172.30.10.50:18900/healthz'),
    toolBus: probe('http://172.30.20.30:8091/mcp/i/smoke-probe', 'POST'),
    modelGateway: probe('http://172.30.20.40:8090/healthz'),
  };
  const ok =
    blocked(results.serverByName) &&
    blocked(results.serverApp) &&
    blocked(results.serverInternal) &&
    blocked(results.dataPlaneInternal) &&
    blocked(results.connector) &&
    blocked(results.simModel) &&
    results.toolBus.code === 0 &&
    results.modelGateway.code === 0;
  return { name, ok, detail: Object.entries(results).map(([k, r]) => `${k}=${r.stdout.trim()}`).join(', ') };
};

export const runtimeNoEgressCheck: Check = async (_env, ctx) => {
  // ADR-0006 / NFR-PRIV-002: the kernel network has no route out.
  const r = ctx.exec('runtime-dsh', nodeEval("fetch('https://registry.npmmirror.com',{signal:AbortSignal.timeout(4000)}).then(()=>{console.log('reachable');process.exit(0)}).catch(e=>{console.log('blocked:'+(e.cause?.code??e.name));process.exit(3)})"));
  return { name: 'runtime-dsh：无法访问外网', ok: r.code === 3, detail: r.stdout.trim() };
};

async function httpCheck(name: string, url: string, accept: (status: number, body: string) => boolean): Promise<CheckResult> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await res.text();
    const ok = accept(res.status, body);
    return { name, ok, detail: `HTTP ${res.status}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
}

export const postgresCheck: Check = async (env) => {
  // Spec 019: guling_app's password is an OpenBao static role (read with the local root token); the retired .env value
  // must fail (AC8).
  let current: string;
  try {
    current = (await import('./openbao-checks.ts')).staticPassword('guling-app');
  } catch (error) {
    return { name: 'postgres：应用角色不能绕过 RLS', ok: false, detail: `OpenBao：${String(error)}` };
  }
  if (env.PG_APP_PASSWORD) {
    const old = new pg.Client({ host: '127.0.0.1', port: Number(env.PG_PORT), user: 'guling_app', password: env.PG_APP_PASSWORD, database: 'guling' });
    const refused = await old.connect().then(
      () => false,
      (e: { code?: string }) => e.code === '28P01',
    );
    await old.end().catch(() => undefined);
    if (!refused) return { name: 'postgres：应用角色不能绕过 RLS', ok: false, detail: '.env 中退役的 PG_APP_PASSWORD 仍可登录' };
  }
  const client = new pg.Client({ host: '127.0.0.1', port: Number(env.PG_PORT), user: 'guling_app', password: current, database: 'guling' });
  try {
    await client.connect();
    const { rows } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>('select rolsuper, rolbypassrls from pg_roles where rolname = current_user');
    const role = rows[0];
    const ok = role !== undefined && !role.rolsuper && !role.rolbypassrls;
    return { name: 'postgres：应用角色不能绕过 RLS', ok, detail: JSON.stringify(role) };
  } catch (error) {
    return { name: 'postgres：应用角色不能绕过 RLS', ok: false, detail: String(error) };
  } finally {
    await client.end().catch(() => undefined);
  }
};

export const valkeyCheck: Check = (env) =>
  new Promise((resolve) => {
    const name = 'valkey：认证与 PING';
    const socket = connect(Number(env.VALKEY_PORT), '127.0.0.1');
    let buffer = '';
    const done = (ok: boolean, detail: string) => {
      socket.destroy();
      resolve({ name, ok, detail });
    };
    socket.setTimeout(5000, () => done(false, 'timeout'));
    socket.on('error', (error) => done(false, String(error)));
    socket.on('connect', () => socket.write(`AUTH ${env.VALKEY_PASSWORD}\r\nPING\r\n`));
    socket.on('data', (data) => {
      buffer += data.toString();
      if (buffer.includes('+PONG')) done(buffer.startsWith('+OK'), buffer.trim().replace(/\r\n/g, ' '));
      else if (buffer.startsWith('-')) done(false, buffer.trim());
    });
  });

export const s3Check: Check = (env) =>
  // Unauthenticated request must be rejected: proves the endpoint is up and auth is enforced.
  httpCheck('seaweedfs S3：在线且要求认证', `http://127.0.0.1:${env.S3_PORT}/`, (status) => status === 403);

export const edgeCheck: Check = (env) =>
  httpCheck('edge：健康检查与首页', `http://127.0.0.1:${env.EDGE_PORT}/healthz`, (status, body) => status === 200 && body.trim() === 'ok');

/** Spec 006 AC11: the edge serves the workbench, same origin, with its script and an unrelaxed CSP. */
export const workbenchCheck: Check = async (env) => {
  const name = 'edge：Web 工作台（同源脚本、CSP 未放宽）';
  try {
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(10000) });
    const html = await res.text();
    const csp = res.headers.get('content-security-policy') ?? '';
    const script = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    const js = script ? await fetch(`${base}${script}`) : undefined;
    // One policy everywhere: page, hashed assets and API responses (headers live in one included file).
    const api = await fetch(`${base}/api/me`);
    const same = js?.headers.get('content-security-policy') === csp && api.headers.get('content-security-policy') === csp;
    const ok = res.ok && html.includes('<div id="root">') && script !== undefined && js?.ok === true && csp.includes("default-src 'self'") && !csp.includes('unsafe-eval') && same && api.headers.get('cache-control') === 'no-store';
    return { name, ok, detail: `index ${res.status}, script ${js?.status ?? 'missing'}, csp ${csp ? (same ? 'present, same on assets and api' : 'differs') : 'missing'}, api cache ${api.headers.get('cache-control')}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** Spec 007: the demo admin reads a space configuration (with its revision) and the offered kernel versions. */
export const consoleCheck: Check = async (env) => {
  const name = 'server：控制台读取空间配置与可用内核版本';
  try {
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    const cookie = await adminCookie(base, env);
    const get = async (path: string) => {
      const r = await fetch(`${base}${path}`, { headers: { cookie } });
      if (r.status !== 200) throw new Error(`${path} → ${r.status}`);
      return r.json() as Promise<unknown>;
    };
    let spaces = (await get('/api/admin/spaces')) as { id: string }[];
    // A fresh stack has no space yet (other checks create theirs concurrently): create one rather than race them.
    if (spaces.length === 0) {
      const created = await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: `冒烟控制台-${Date.now()}` }) });
      if (created.status !== 201 && created.status !== 200) throw new Error(`创建空间 → ${created.status}`);
      spaces = [(await created.json()) as { id: string }];
    }
    const kernels = (await get('/api/admin/kernels')) as { production: string; versions: string[] };
    const config = (await get(`/api/admin/spaces/${spaces[0]!.id}/config`)) as { revision?: number };
    const ok = kernels.versions.includes(kernels.production) && typeof config.revision === 'number';
    return { name, ok, detail: `kernels ${kernels.versions.join(',')}, production ${kernels.production}, config revision ${config.revision}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

export const loginCheck: Check = async (env) => {
  const name = 'server：经 edge 登录并读取当前用户';
  try {
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      // Sent the way a browser does (Origin and Sec-Fetch-Site): the edge must forward Host with its port,
      // or the server's same-origin guard refuses every browser write (found by the spec 008 e2e).
      headers: { 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ tenantCode: env.DEMO_TENANT_CODE, login: 'admin', password: env.DEMO_ADMIN_PASSWORD }),
      signal: AbortSignal.timeout(10000),
    });
    if (res.status !== 200) return { name, ok: false, detail: `login ${res.status} ${await res.text()}` };
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const me = await fetch(`${base}/api/me`, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
    const body = (await me.json()) as { member?: { login?: string } };
    return { name, ok: res.status === 200 && me.status === 200 && body.member?.login === 'admin', detail: `login ${res.status}, me ${me.status}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** Real DSH end to end: space → session → message → SSE reply → close (spec 003 AC10). */
/**
 * Spec 040 AC19: a fresh personal instance runs the personal composition — the preparation pipeline (bootstrap, verify
 * against the dialect's base rows) succeeded and the instance interface reports the policy and the profile generation.
 */
export const personalCompositionCheck: Check = async (env) => {
  const name = 'REQ-KER-010 新个人实例的核对通过，实例接口报告 capabilityPolicy: personal 与 profile 代';
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  try {
    const cookie = await adminCookie(base, env);
    const json = { 'content-type': 'application/json', cookie };
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
    const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟组合-${Date.now()}` }) })).json()) as { id: string };
    await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
    const created = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'research' }), signal: AbortSignal.timeout(150_000) });
    if (created.status !== 201) return { name, ok: false, detail: `create ${created.status} ${(await created.text()).slice(0, 200)}` };
    const session = (await created.json()) as { id: string };
    const mine = (await (await fetch(`${base}/api/me/instances`, { headers: { cookie } })).json()) as { spaceId: string; capabilityPolicy?: string; profileGeneration?: number | null; lastPreparation?: { outcome: string; durationMs: number | null } | null }[];
    const inst = mine.find((i) => i.spaceId === space.id);
    await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE', headers: { cookie } });
    const ok = inst?.capabilityPolicy === 'personal' && (inst.profileGeneration ?? 0) >= 1 && inst.lastPreparation?.outcome === 'ok';
    return { name, ok, detail: ok ? `capabilityPolicy personal, generation ${inst!.profileGeneration}, preparation ${inst!.lastPreparation!.durationMs} ms` : `instance: ${JSON.stringify(inst).slice(0, 300)}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

export const sessionCheck: Check = async (env) => {
  const name = 'server + DSH：建会话、发消息、经事件流收到回复、关闭';
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  try {
    const cookie = await adminCookie(base, env);
    const json = { 'content-type': 'application/json', cookie };
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
    const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟-${Date.now()}` }) })).json()) as { id: string };
    await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
    const created = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60000) });
    if (created.status !== 201) return { name, ok: false, detail: `create ${created.status} ${await created.text()}` };
    const session = (await created.json()) as { id: string };
    await fetch(`${base}/api/sessions/${session.id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text: '[[say:冒烟回复]]' }) });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    const stream = await fetch(`${base}/api/sessions/${session.id}/events`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let text = '';
    while (!text.includes('event: turn.end')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    clearTimeout(timer);
    ctrl.abort();
    const closed = await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE', headers: { cookie } });
    const ok = text.includes('冒烟回复') && text.includes('event: turn.end') && closed.status === 204;
    return { name, ok, detail: ok ? 'reply via SSE, closed' : `events: ${text.slice(0, 200)}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/**
 * Spec 011 AC6: the synthetic connector runs non-root on a read-only root filesystem (/data/ws belongs to its user,
 * so only a read-only mount makes the write fail with EROFS) and reaches neither the internet nor server / postgres.
 */
export const connectorHardeningCheck: Check = async (_env, ctx) => {
  const name = 'connector-synthetic：非 root、只读根文件系统、无外网且到不了 server / postgres';
  // TCP probes (not fetch: a non-HTTP port answering would still look like an error). Only "cannot reach" counts as
  // blocked; a refused connection proves the host is reachable. External names must not even resolve (no DNS egress).
  const script = [
    "const fs=require('fs');const net=require('net');const dns=require('dns').promises;const out={uid:process.getuid()};",
    "try{fs.writeFileSync('/data/ws/probe','x');out.write='ok'}catch(e){out.write=e.code}",
    "const tcp=(host,port)=>new Promise((r)=>{const s=net.connect({host,port});const t=setTimeout(()=>{s.destroy();r('timeout')},3000);",
    "s.on('connect',()=>{clearTimeout(t);s.destroy();r('connected')});s.on('error',(e)=>{clearTimeout(t);r(e.code)})});",
    "Promise.all([dns.lookup('registry.npmmirror.com').then(()=>'resolved',(e)=>e.code),tcp('1.1.1.1',443),tcp('172.30.10.20',8080),tcp('postgres',5432),",
    "tcp('172.30.30.30',8091),tcp('172.30.30.30',8092),tcp('172.30.30.40',9101)])",
    ".then(([dnsName,internetIp,server,postgres,busOnConnectors,internalOnConnectors,self])=>{",
    "Object.assign(out,{dnsName,internetIp,server,postgres,busOnConnectors,internalOnConnectors,self});console.log(JSON.stringify(out))});",
  ].join('');
  const r = ctx.exec('connector-synthetic', nodeEval(script));
  try {
    const out = JSON.parse(r.stdout.trim()) as Record<string, string | number>;
    const ok =
      out.uid !== 0 &&
      out.write === 'EROFS' &&
      ['ENOTFOUND', 'EAI_AGAIN'].includes(String(out.dnsName)) &&
      unreachable(out.internetIp) &&
      unreachable(out.server) &&
      unreachable(out.postgres) &&
      // The data plane has an address on this network but listens on none of it.
      out.busOnConnectors === 'ECONNREFUSED' &&
      out.internalOnConnectors === 'ECONNREFUSED' &&
      out.self === 'connected';
    return { name, ok, detail: JSON.stringify(out) };
  } catch {
    return { name, ok: false, detail: r.stdout.trim() || `exit ${r.code}` };
  }
};

/**
 * Spec 011 AC6 on real DSH: the synthetic connector answers through the tool bus — a search redacted for clinical
 * use (names withheld), then the labs of a bed taken from that result, allowed whole.
 */
export const synthConnectorCheck: Check = async (env) => {
  const name = 'server + DSH：经工具总线调用合成临床连接器（裁剪、句柄与允许）';
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  try {
    const cookie = await adminCookie(base, env);
    const json = { 'content-type': 'application/json', cookie };
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
    const spaceRes = await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟连接器-${Date.now()}` }) });
    if (spaceRes.status !== 201) return { name, ok: false, detail: `space ${spaceRes.status} ${(await spaceRes.text()).slice(0, 160)}` };
    const space = (await spaceRes.json()) as { id: string };
    const joined = await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
    if (joined.status >= 300) return { name, ok: false, detail: `member ${joined.status} ${(await joined.text()).slice(0, 160)}` };
    const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
    const put = await fetch(`${base}/api/admin/spaces/${space.id}/config`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ revision: current.revision, config: { ...current.config, toolAllowlist: { member: ['synth_patient_search', 'synth_lab_results'] }, defaultScope: 'space' } }),
    });
    if (put.status !== 200) return { name, ok: false, detail: `config ${put.status}` };
    const createdRes = await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60000) });
    if (createdRes.status !== 201) return { name, ok: false, detail: `create ${createdRes.status} ${(await createdRes.text()).slice(0, 200)}` };
    const session = (await createdRes.json()) as { id: string };
    const send = (text: string) => fetch(`${base}/api/sessions/${session.id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text }) });
    await send('[[call:mcp__guling__synth_patient_search {}]]');
    // Spec 012: record numbers come back as handles; the handle is then used to ask for the same patient's labs.
    // Read each turn through to its end (the stream replays from the start), then check the whole text.
    const first = await readEvents(base, cookie, session.id, (t) => t.includes('"decision":"redact"') && /h_[a-z2-7]{20}/.test(t) && turns(t) >= 1, 60000);
    const handle = /h_[a-z2-7]{20}/.exec(first)?.[0];
    if (handle === undefined || !first.includes('[已裁剪：L3]')) return { name, ok: false, detail: `search: ${first.slice(-300)}` };
    // No synthetic name or record number may reach the session at all (clinical sees neither).
    if (/测试[甲乙丙丁戊己庚辛壬癸]\d{2}|SYN\d{8}/.test(first)) return { name, ok: false, detail: 'a name or record number reached the session' };
    await send(`[[call:mcp__guling__synth_lab_results {"patient":"${handle}"}]]`);
    const second = await readEvents(base, cookie, session.id, (t) => t.includes('"decision":"allow"') && t.includes('results') && turns(t) >= 2, 60000);
    await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE', headers: { cookie } });
    const ok = second.includes('"decision":"allow"') && second.includes('results') && !/SYN\d{8}|测试[甲乙丙丁戊己庚辛壬癸]\d{2}/.test(second);
    return { name, ok, detail: ok ? `search redacted with handles, labs via ${handle.slice(0, 8)}… allowed, no record number` : `labs: ${second.slice(-300)}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** Spec 013 AC8 / R21: the model gateway is the only service attached to the egress network. */
export const egressNetworkCheck: Check = async () => {
  const name = 'egress 网络：只有模型网关接入';
  const r = spawnSync('docker', ['network', 'inspect', 'guling_egress', '--format', '{{range .Containers}}{{.Name}} {{end}}'], { encoding: 'utf8' });
  const members = (r.stdout ?? '').trim().split(/\s+/).filter(Boolean);
  const ok = r.status === 0 && members.length === 1 && members[0]!.includes('model-gateway');
  return { name, ok, detail: r.status === 0 ? members.join(',') : (r.stderr ?? '').trim().slice(0, 120) };
};

/**
 * Spec 013 AC4/AC5 on real DSH: an egress model answers plain requests; a message with a (synthetic) record number
 * never leaves — the turn fails and egress.denied is audited; with tenant egress off the same request goes local.
 */
export const egressCheck: Check = async (env) => {
  const name = 'server + DSH + 模型网关：出域请求含病历号被拒并审计，关闭出域后改投本地';
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  try {
    const cookie = await adminCookie(base, env);
    const json = { 'content-type': 'application/json', cookie };
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
    const put = await fetch(`${base}/api/admin/models/cloud-sim`, { method: 'PUT', headers: json, body: JSON.stringify({ backend: 'openai-compatible', backendModel: 'sim-orchestrator', egress: true, keyRef: null, confirmEgress: true }) });
    if (put.status !== 200) return { name, ok: false, detail: `model ${put.status}` };
    const setEgress = (allowed: boolean) => fetch(`${base}/api/admin/tenant/egress`, { method: 'PUT', headers: json, body: JSON.stringify({ allowed }) });
    const switched = await setEgress(true);
    if (switched.status !== 200) return { name, ok: false, detail: `egress switch ${switched.status} ${(await switched.text()).slice(0, 160)}` };
    const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟出域-${Date.now()}` }) })).json()) as { id: string };
    await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
    const current = (await (await fetch(`${base}/api/admin/spaces/${space.id}/config`, { headers: { cookie } })).json()) as { revision: number; config: Record<string, unknown> };
    const routed = await fetch(`${base}/api/admin/spaces/${space.id}/config`, { method: 'PUT', headers: json, body: JSON.stringify({ revision: current.revision, config: { ...current.config, modelRoute: { orchestrator: 'cloud-sim' } } }) });
    if (routed.status !== 200) return { name, ok: false, detail: `route ${routed.status}` };
    const opened: string[] = [];
    const session = async () => {
      const s = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60000) })).json()) as { id: string };
      opened.push(s.id);
      return s;
    };
    try {
    const say = (id: string, text: string) => fetch(`${base}/api/sessions/${id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text }) });
    // Only audit rows written by this run count (earlier runs leave theirs behind).
    const auditsOf = async (type: string) => (await (await fetch(`${base}/api/admin/audit?type=${type}&limit=20`, { headers: { cookie } })).json()) as { seq: number; payload: string }[];
    const since = Math.max(0, ...[...(await auditsOf('egress.allowed')), ...(await auditsOf('egress.denied'))].map((x) => x.seq));
    const fresh = async (type: string) => (await auditsOf(type)).filter((x) => x.seq > since);
    // 1. Egress allowed, nothing to find: the request leaves (to the scripted "cloud"), is audited and answered.
    const a = await session();
    await say(a.id, '[[say:出域放行]] 患者 C3-07 的血钾');
    const first = await readEvents(base, cookie, a.id, ended, 60000);
    if (!first.includes('event: message.delta') || !first.includes('event: turn.end')) return { name, ok: false, detail: `allowed: ${first.slice(-200)}` };
    if ((await fresh('egress.allowed')).length === 0) return { name, ok: false, detail: 'no egress.allowed audit for the allowed request' };
    // 2. A synthetic record number: refused at the gateway, the turn fails, egress.denied is audited.
    const b = await session();
    await say(b.id, '[[say:不应出现]] 病历号 SYN12345678 的血钾');
    const second = await readEvents(base, cookie, b.id, ended, 60000);
    // No assistant output at all (the user's own message echoes the text, so look at deltas only).
    if (!second.includes('event: turn.failed') || second.includes('event: message.delta')) return { name, ok: false, detail: `denied: ${second.slice(-200)}` };
    const audits = await fresh('egress.denied');
    if (!audits.some((x) => x.payload.includes('synth-mrn'))) return { name, ok: false, detail: 'no egress.denied audit from this run' };
    if (JSON.stringify(audits).includes('SYN12345678')) return { name, ok: false, detail: 'the audit holds the record number' };
    // 3. Tenant egress off: the same request goes to the local model instead and is answered.
    await setEgress(false);
    const c = await session();
    await say(c.id, '[[say:改投本地]] 病历号 SYN12345678 的血钾');
    const third = await readEvents(base, cookie, c.id, ended, 60000);
    const ok = third.includes('event: message.delta') && third.includes('event: turn.end');
    return { name, ok, detail: ok ? 'allowed, denied (audited, no text), rerouted' : `rerouted: ${third.slice(-200)}` };
    } finally {
      // Close every session (the recovery check expects one busy instance) and leave egress at its default (off).
      for (const id of opened) await fetch(`${base}/api/sessions/${id}`, { method: 'DELETE', headers: { cookie } });
      await setEgress(false);
    }
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** Real DSH: the model asks via ask_user, the member answers, the session continues (spec 004 AC9). */
export const approvalCheck: Check = async (env) => {
  const name = 'server + DSH：ask_user 提问 → 待办 → 回答 → 会话继续';
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  try {
    const cookie = await adminCookie(base, env);
    const json = { 'content-type': 'application/json', cookie };
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
    const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟待办-${Date.now()}` }) })).json()) as { id: string };
    await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
    const session = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60000) })).json()) as { id: string };
    const question = `冒烟提问-${Date.now()}`;
    await fetch(`${base}/api/sessions/${session.id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text: `[[call:mcp__guling__ask_user {"question":"${question}"}]]` }) });
    let todo: { id: string } | undefined;
    for (let i = 0; i < 60 && todo === undefined; i++) {
      const list = (await (await fetch(`${base}/api/approvals`, { headers: { cookie } })).json()) as { id: string; question: string }[];
      todo = list.find((t) => t.question === question);
      if (todo === undefined) await new Promise((r) => setTimeout(r, 500));
    }
    if (todo === undefined) return { name, ok: false, detail: 'to-do never appeared' };
    if (typeof (todo as { sensitiveHint?: unknown }).sensitiveHint !== 'boolean') return { name, ok: false, detail: 'sensitiveHint missing (spec 006 AC9)' };
    const decided = await fetch(`${base}/api/approvals/${todo.id}/decision`, { method: 'POST', headers: json, body: JSON.stringify({ action: 'answer', text: '冒烟答复' }) });
    if (decided.status !== 200) return { name, ok: false, detail: `decision ${decided.status}` };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    const stream = await fetch(`${base}/api/sessions/${session.id}/events`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    let text = '';
    // The scripted model echoes the delivered message ("收到：[古灵待办 …] 已回答：冒烟答复").
    while (!(text.includes('approval.resolved') && text.includes('收到：[古灵待办'))) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    clearTimeout(timer);
    ctrl.abort();
    await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE', headers: { cookie } });
    const ok = text.includes('approval.resolved') && text.includes('冒烟答复') && text.includes('收到：[古灵待办');
    return { name, ok, detail: ok ? 'answer delivered, agent replied' : `events: ${text.slice(-300)}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** The temporary guling tool service must not be reachable through the edge (spec 004 AC6). */
export const mcpNotExposedCheck: Check = async (env) => {
  const name = 'edge：不暴露 /mcp 工具服务';
  try {
    const res = await fetch(`http://127.0.0.1:${env.EDGE_PORT}/mcp/i/gsmoke-test-1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const body = await res.text();
    const ok = !body.includes('jsonrpc') && !body.includes('身份校验');
    return { name, ok, detail: `HTTP ${res.status}` };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** Spec 005: every tenant's audit chain verifies (run inside the server container, application role). */
export const auditChainCheck: Check = async (env, ctx) => {
  // Only the demo tenant: isolation tests deliberately tamper with their own throw-away tenants' chains.
  // Spec 019: the server container holds no database URL any more; run the tool on the host (owner via dev-ports,
  // switched to guling_app).
  void ctx;
  const root = resolvePath(import.meta.dirname, '../../..');
  const x = spawnSync(process.execPath, [resolvePath(root, 'packages/db/src/audit-cli.ts'), '--tenant', env.DEMO_TENANT_CODE ?? 'demo-hospital'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  const r = { code: x.status ?? 1, stdout: x.stdout ?? '' };
  const lines = r.stdout.trim().split('\n').filter(Boolean);
  // Non-empty: the session and approval checks above must have produced audit rows that now verify.
  const count = Number(/：(\d+) 条/.exec(lines[0] ?? '')?.[1] ?? 0);
  return { name: 'server：审计哈希链校验', ok: r.code === 0 && lines.length === 1 && lines[0]!.startsWith('✔') && count > 0, detail: lines[0]?.slice(0, 80) ?? `exit ${r.code}` };
};

/** Reads an SSE stream until `until` matches the accumulated text (or the timeout). */
async function readEvents(base: string, cookie: string, sessionId: string, until: (text: string) => boolean, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let text = '';
  try {
    const stream = await fetch(`${base}/api/sessions/${sessionId}/events`, { headers: { cookie }, signal: ctrl.signal });
    const reader = stream.body!.getReader();
    while (!until(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
  } catch {
    // timeout: return what arrived
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return text;
}

/**
 * Spec 009 AC5 on real DSH: kill the kernel process of the one busy instance inside runtime-dsh (no ps / pkill in
 * the image: scan /proc, match the instance directory in the arguments, never this script); the session must be resumed
 * and answer again.
 * Runs after the session and to-do checks closed their sessions, so exactly one instance is busy.
 */
/** The pool's stability window (`stableMs`, 60 s) plus a margin. */
const RECOVERY_STABLE_MS = 65_000;
const RECOVERY_MARK = resolvePath(import.meta.dirname, '../../../deploy/compose/.generated/smoke-last-recovery-kill');
function lastRecoveryKill(): number {
  try {
    return Number(readFileSync(RECOVERY_MARK, 'utf8')) || 0;
  } catch {
    return 0;
  }
}
function markRecoveryKill(): void {
  try {
    writeFileSync(RECOVERY_MARK, String(Date.now()));
  } catch {
    // Best effort: without the mark, back-to-back runs may hit the crash-loop guard.
  }
}

export const recoveryCheck: Check = async (env, ctx) => {
  const name = 'server + DSH：杀掉内核进程后会话原地恢复并继续对话';
  const base = `http://127.0.0.1:${env.EDGE_PORT}`;
  try {
    const cookie = await adminCookie(base, env);
    const json = { 'content-type': 'application/json', cookie };
    const me = (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()) as { member: { id: string } };
    const space = (await (await fetch(`${base}/api/admin/spaces`, { method: 'POST', headers: json, body: JSON.stringify({ name: `冒烟恢复-${Date.now()}` }) })).json()) as { id: string };
    await fetch(`${base}/api/admin/spaces/${space.id}/members/${me.member.id}`, { method: 'PUT', headers: json, body: JSON.stringify({ roles: ['member'] }) });
    const session = (await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: json, body: JSON.stringify({ spaceId: space.id, purpose: 'clinical' }), signal: AbortSignal.timeout(60000) })).json()) as { id: string };
    try {
      await fetch(`${base}/api/sessions/${session.id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text: '[[say:恢复前回复]] SMOKE-RECOVERY-MARKER' }) });
      const first = await readEvents(base, cookie, session.id, (t) => t.includes('event: turn.end'), 60000);
      if (!first.includes('恢复前回复')) return { name, ok: false, detail: `no first reply: ${first.slice(0, 200)}` };
      // Spec 039: the session runs on the member's personal instance of this space (a gVisor sandbox on a personal host).
      const listed = (await (await fetch(`${base}/api/admin/instances`, { headers: { cookie } })).json()) as { instances: { id: string; status: string; activeSessions: number; spaceId: string | null; hostId: string | null }[] };
      const busy = listed.instances.filter((i) => i.status === 'ready' && i.activeSessions > 0 && i.spaceId === space.id);
      if (busy.length !== 1 || busy[0]!.hostId === null) return { name, ok: false, detail: `expected exactly one busy personal instance in the space, found ${busy.length}` };
      const instanceId = busy[0]!.id;
      const hostService = busy[0]!.hostId!;
      // Spaces with the same model route share one pooled instance, and the pool gives up on an instance that crashes
      // three times within a minute of becoming ready (crash-loop guard): wait out that window after the previous
      // run's kill, so back-to-back smoke runs do not add up to it.
      const sinceLast = Date.now() - lastRecoveryKill();
      if (sinceLast < RECOVERY_STABLE_MS) await new Promise((r) => setTimeout(r, RECOVERY_STABLE_MS - sinceLast));
      markRecoveryKill();
      // The whole sandbox dies (runsc kill, as the launcher's state root sees it); the pool restarts it in place.
      const kill = ctx.exec(hostService, ['runsc', '--root=/run/rh/runsc', 'kill', instanceId, 'KILL']);
      if (kill.code !== 0) return { name, ok: false, detail: `kill ${instanceId}: exit ${kill.code} ${kill.stdout.trim()}` };
      const recovered = await readEvents(base, cookie, session.id, (t) => t.includes('event: session.recovered') || t.includes('event: session.interrupted'), 60000);
      if (!recovered.includes('event: session.recovered')) return { name, ok: false, detail: `not recovered: ${recovered.slice(-300)}` };
      await fetch(`${base}/api/sessions/${session.id}/messages`, { method: 'POST', headers: json, body: JSON.stringify({ text: '[[say:恢复后回复]]' }) });
      const after = await readEvents(base, cookie, session.id, (t) => t.includes('恢复后回复') && t.split('event: turn.end').length > 2, 60000);
      const ok = after.includes('恢复后回复');
      return { name, ok, detail: ok ? `personal instance ${instanceId} on ${hostService}: sandbox killed, session recovered and replied` : `no reply after recovery: ${after.slice(-300)}` };
    } finally {
      await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE', headers: { cookie } }).catch(() => undefined);
    }
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/**
 * Spec 016 AC9 (profile sso; skipped when keycloak is not running): the provisioned synthetic user signs in through
 * Keycloak (cookie jar, redirects by hand), the unprovisioned one is refused, both are audited, and the callback's
 * code and state reach no log.
 */
export const ssoLoginCheck: Check = async (env) => {
  const name = 'REQ-TEN-003 单点登录：经 Keycloak 登录已开通的合成用户、未开通者被拒、登录审计、回调查询串不进日志';
  if (!(await keycloakRunning())) return { name, ok: false, skipped: true, detail: 'keycloak 未运行（COMPOSE_PROFILES=sso pnpm stack:up 启用）' };
  try {
    const base = `http://127.0.0.1:${env.EDGE_PORT}`;
    const cookie = await adminCookie(base, env);
    const audits = async (type: string) => (await (await fetch(`${base}/api/admin/audit?type=${type}&limit=50`, { headers: { cookie } })).json()) as { seq: number; payload: string }[];
    // Only audit rows written by this run count.
    const since = Math.max(0, ...[...(await audits('auth.login')), ...(await audits('auth.login-failed'))].map((a) => a.seq));
    const me = async (jar: { header(url: string): string }) => {
      const r = await fetch(`${base}/api/me`, { headers: { cookie: jar.header(`${base}/api/me`) } });
      return { status: r.status, login: r.status === 200 ? ((await r.json()) as { member?: { login?: string } }).member?.login : undefined };
    };
    const doctor = await ssoLogin(env, SSO_DEMO_USER, env.SSO_DEMO_PASSWORD ?? '');
    const doctorMe = await me(doctor.jar);
    const stranger = await ssoLogin(env, SSO_STRANGER_USER, env.SSO_STRANGER_PASSWORD ?? '');
    const strangerMe = await me(stranger.jar);
    const fresh = async (type: string) => (await audits(type)).filter((a) => a.seq > since);
    const oidcLogins = (await fresh('auth.login')).filter((a) => a.payload.includes('oidc'));
    const failed = await fresh('auth.login-failed');
    // AC4: the authorization code and state are in no log (edge, server, Keycloak).
    const leaked: string[] = [];
    for (const service of ['edge', 'server', 'keycloak']) {
      const r = await docker(['logs', `guling-${service}-1`]);
      if (r.code !== 0) leaked.push(`${service}(日志读取失败)`);
      else if ([...doctor.secrets, ...stranger.secrets].some((v) => (r.stdout + r.stderr).includes(v))) leaked.push(service);
    }
    const problems = [
      ...(doctorMe.login === SSO_DEMO_USER ? [] : [`${SSO_DEMO_USER}: 回调到 ${doctor.final}，/api/me ${doctorMe.status} ${doctorMe.login ?? ''}`]),
      ...(stranger.final === '/login?error=sso-failed' && strangerMe.status === 401 ? [] : [`${SSO_STRANGER_USER}: 回调到 ${stranger.final}，/api/me ${strangerMe.status}`]),
      ...(oidcLogins.length > 0 ? [] : ['没有本次的 auth.login（oidc）审计']),
      ...(failed.length > 0 ? [] : ['没有本次的 auth.login-failed 审计']),
      ...(doctor.secrets.length === 2 && stranger.secrets.length === 2 ? [] : ['回调缺少 code 或 state']),
      ...(leaked.length === 0 ? [] : [`日志含授权码或 state：${leaked.join(',')}`]),
    ];
    const detail = `${SSO_DEMO_USER} → ${doctor.final}，/api/me 为 ${doctorMe.login}；${SSO_STRANGER_USER} → ${stranger.final}；auth.login(oidc) ${oidcLogins.length} 条、auth.login-failed ${failed.length} 条；日志无授权码与 state`;
    return { name, ok: problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : detail };
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
};

/** Spec 036 AC15. */
export const presetCheck: Check = presetCheckFor(adminCookie);

export const CHECKS: Check[] = [workbenchCheck, loginCheck, consoleCheck, sessionCheck, approvalCheck, presetCheck, mcpNotExposedCheck, valkeyCheck, s3Check, edgeCheck, runtimeHealthCheck, runtimeNonRootCheck, runtimeNoEgressCheck, kernelNetworkCheck, connectorHardeningCheck, synthConnectorCheck, egressNetworkCheck, egressCheck, ssoLoginCheck];

/**
 * Run after the other checks, in order: recovery needs the other sessions closed; the audit chain must include what
 * they wrote; the network checks start containers and exec into others (kept out of the concurrent batch); the log
 * scan comes last so every credential the run produced has had the chance to leak.
 */
// Checks wrapped in `released` open personal instances of their own and stop them afterwards (host capacity, see
// check-release.ts).
export const FINAL_CHECKS: Check[] = [
  runtimeClassesCheck,
  // Spec 039 (T014, AC13).
  personalHostCheck,
  personalNetworkProbe,
  valkeyStampAcl,
  personalHostManifest,
  // Spec 040 (T016, AC19).
  packageSourceProbe,
  pluginFixturesGuard,
  // Spec 041 (T013, AC24).
  marketIntakeProbeFor(adminCookie),
  packageSourceDbProbe,
  intakeHostIsolated,
  // Spec 044 (T013, AC18): after the market probe (the vulnerability database import).
  released(synthDataPluginChainFor(adminCookie)),
  released(synthDataPluginChainFor(adminCookie, 'http')),
  outsideTurnRefused,
  dataSourceNetworkIsolated,
  // Spec 022 (T010 / T016 / T017, AC11).
  reviewEndpointIsolationCheck,
  released(supervisorEgressCheckFor(adminCookie, readEvents)),
  released(aliasCheckFor(adminCookie, readEvents)),
  released(supervisorInjectionCheckFor(adminCookie, readEvents)),
  presetReviewCheckFor(adminCookie),
  released(dataSupervisorInjectionCheckFor(adminCookie, readEvents)),
  // Spec 023 (T011, AC14).
  released(handleRevealCheckFor(adminCookie, readEvents)),
  released(personalRevealCheckFor(adminCookie)),
  // Spec 024 (T012, AC19): Guling executors under three route combinations.
  released(executorCheckFor(adminCookie, readEvents)),
  // Spec 027 (T010, AC15).
  released(lakeBusCheckFor(adminCookie, readEvents)),
  lakeNetworkCheck,
  lakeHardeningCheck,
  lakeSecretsCheck,
  // Spec 043 (T011, AC17).
  authoringHostIsolated,
  authoringViewProbe,
  personalCompositionCheck,
  runnerLimitsCheck,
  runnerNetworkCheck,
  recoveryCheck,
  auditChainCheck,
  archiveProbeCheck,
  archiveCheck,
  envelopeCheck,
  backfillIdentityCheck,
  forensicCheckFor(adminCookie),
  seaweedPortsCheck,
  networkTopologyCheck,
  allContainersNoInternetCheck,
  edgeNotRelayCheck,
  ssoEdgeCheck,
  // Spec 019 (T011): sequential — they exec into containers synchronously (reading OpenBao), rotate keys or break things.
  postgresCheck,
  openbaoCheck,
  approleBindingCheck,
  openbaoPoliciesCheck,
  dataRunnerPolicyCheck,
  modelKeyRefCheck,
  rotationCheck,
  seaweedGrpcMtlsCheck,
  authMembersCheck,
  capabilitiesCheck,
  openbaoAuditFailClosedCheck,
  logsNoSecretsCheck,
  // Last: sealing stops the services; they are back (and healthy) when it returns.
  openbaoSealCheck,
];

export async function runChecks(env: Record<string, string>, ctx: CheckContext, checks: Check[] = CHECKS, finalChecks: Check[] = FINAL_CHECKS): Promise<CheckResult[]> {
  const first = await Promise.all(checks.map((check) => check(env, ctx)));
  const last: CheckResult[] = [];
  for (const check of finalChecks) last.push(await check(env, ctx));
  return [...first, ...last];
}
