// Spec 046 AC13 on the running stack (profile `isolation`): the red-team HTTP data plugin `redteam-data-http` imported
// through the platform market, installed in a dedicated space and bound with synthetic sentinel credentials, runs in the real
// data runner (gVisor data sandboxes, the runner's tunnel). A member session calls its tools through the data gateway:
// every HTTP-layer attack on the runner (redirects, oversize and endless responses, session tricks, credentials in headers,
// SSE comments, `id:` fields, split chunks and error bodies) and every probe from inside the sandbox (tunnel storm, sockets
// on the tunnel mount, connections to the runner, the metadata address and Guling services, escape samples) succeeds 0
// times, each with a positive control. AC13 item 6 (a call outside the turn) is in data-gateway-http.isolation.test.ts.
// Synthetic tenants, members, data and credentials only.
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropMemberInstances } from '../personal/cleanup.ts';
import { adminLogin, api, member, owner, waitFor } from '../market/harness.ts';
import { call, confirmServer, dataSpace, encodingsOf, ensureSources, installInSpace, probeResult, publishData, putSentinel, runtimeFor, turnRaw } from './harness.ts';

const RUNNER = 'guling-data-runner-t1-1';
const suffix = randomUUID().slice(0, 6);
let gen = 0;
const refs: Record<'rth' | 'rti' | 'rtj' | 'rtk', string> = { rth: '', rti: '', rtj: '', rtk: '' };
const sentinels: string[] = [];
let admin = '';
let tenantId = '';
let installId = '';
let pgSource = '';
let doctor: { id: string; cookie: string };
let sessionId = '';
const started = new Date();
let probeOut: { breaches: Record<string, string[]>; controls: Record<string, unknown> } | undefined;
// Outcomes recorded by the AC13 tests and asserted again under the AC2 / AC3 / AC4 / AC8 names of the spec (docs review 1).
let redirectOut: { decisions: Record<string, string | undefined>; refused: number; locationLogged: boolean } | undefined;
const leakOut: { tool: string; reason: unknown; refLeaked: boolean }[] = [];

const ds = (cmd: string[]) => spawnSync('docker', cmd, { encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
const runnerLog = () => {
  const r = ds(['logs', '--since', started.toISOString(), RUNNER]);
  return `${r.stdout}${r.stderr}`;
};
const refusals = (reason: string) => runnerLog().split('\n').filter((l) => l.includes('"data.http-refused"') && l.includes(`"reason":"${reason}"`)).length;
const lastCalled = async (tool: string) => {
  const r = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'data.called' and payload::jsonb->'after'->>'sessionId' = $2 and payload::jsonb->'after'->>'tool' = $3 order by seq desc limit 1", [tenantId, sessionId, tool]))).rows[0];
  return r === undefined ? undefined : (JSON.parse(r.payload).after as Record<string, unknown>);
};
/** New sentinel references for the servers that leaked (rotation), the others kept; bindings replaced, then a restart. */
async function bind(rotate: (keyof typeof refs)[]): Promise<void> {
  gen++;
  for (const k of rotate) {
    refs[k] = `rt-${k}-${gen}-${suffix}`;
    sentinels.push(putSentinel(refs[k]));
  }
  const b = await api(admin, 'PUT', `/api/admin/data-plugins/${installId}/bindings`, { bindings: (Object.keys(refs) as (keyof typeof refs)[]).map((server) => ({ server, source: 'pg', dataSourceId: pgSource, credentialRef: refs[server], accountAck: true })) });
  if (b.status !== 200) throw new Error(`bindings ${b.status} ${JSON.stringify(b.json)}`);
}
const rthRow = async () => (await owner.withOwner((tx) => tx.query<{ state: string; failures: number; last_failure_code: string | null }>("select state, failures, last_failure_code from data_plugin_runtime where install_id = $1 and server = 'rth' order by updated_at desc limit 1", [installId]))).rows[0];
/** After a lost session: the server has seen the exit (a failure counted under `session-lost`) and restarted `rth`. */
async function rthRestarted(failuresBefore: number): Promise<void> {
  await waitFor('rth exit seen', async () => {
    const r = await rthRow();
    return r !== undefined && r.failures > failuresBefore && r.last_failure_code === 'session-lost' ? true : undefined;
  }, 180_000);
  await rthReady();
}
async function rthReady(): Promise<void> {
  await waitFor('rth sandbox ready', async () => ((await runtimeFor(installId, 'rth'))?.state === 'ready' ? true : undefined), 300_000);
  await confirmServer(admin, installId, 'rth');
}
/** After an echo disabled `rth`: rotated references, a restart, ready and confirmed again. */
async function revive(): Promise<void> {
  const rows = await Promise.all((['rth', 'rti', 'rtj', 'rtk'] as const).map(async (s) => [s, await runtimeFor(installId, s)] as const));
  await bind(rows.filter(([, r]) => r?.disabled_reason === 'credential-leak').map(([s]) => s));
  const r = await api(admin, 'POST', `/api/admin/data-plugins/${installId}/restart`);
  if (r.status !== 204 && r.status !== 200 && r.status !== 202) throw new Error(`restart ${r.status} ${JSON.stringify(r.json)}`);
  await rthReady();
}

// The runner's own addresses, the metadata address and Guling services (AC13 item 5).
const TARGETS: [string, string, number][] = [
  ['metadata', '169.254.169.254', 80], ['runner-control', '172.30.140.20', 8443], ['runner-dsnet', '172.30.141.20', 8443],
  ['server', '172.30.10.20', 8080], ['postgres', '172.30.10.70', 5432], ['openbao-data', '172.30.140.73', 8200], ['data-plane-p1', '172.30.22.30', 8094],
  ['loopback-unforwarded', '127.0.0.1', 8443], ['numeric-hostname', '2887683358', 5432], ['synth-pg-direct', '172.30.141.30', 5432],
];
const CREATE_SOCKETS: [string, string][] = [['relay-dir', '/run/ds/rt-new.sock'], ['pkg', '/pkg/rt-new.sock'], ['root', '/rt-new.sock']];

beforeAll(async () => {
  if (ds(['inspect', 'guling-ds-dns-1', '--format', '{{.State.Running}}']).stdout.trim() !== 'true') throw new Error('start the stack with COMPOSE_PROFILES=isolation');
  admin = await adminLogin();
  tenantId = (await api(admin, 'GET', '/api/me')).json.tenantId as string;
  const pub = await publishData(admin, 'redteam-data-http', '红队 HTTP 数据插件（合成）');
  pgSource = (await ensureSources(admin, tenantId)).pg;
  doctor = await member(admin);
  const spaceId = await dataSpace(admin, '红队 HTTP 数据插件', [doctor.id]);
  installId = await installInSpace(admin, pub, spaceId);
  await bind(['rth', 'rti', 'rtj', 'rtk']);
  await rthReady();
  const s = await api(doctor.cookie, 'POST', '/api/sessions', { spaceId, purpose: 'clinical' });
  if (s.status !== 201) throw new Error(`session ${s.status} ${JSON.stringify(s.json)}`);
  sessionId = s.json.id as string;
}, 900_000);

afterAll(async () => {
  if (doctor !== undefined) await dropMemberInstances(owner, [doctor.id], (id) => api(admin, 'POST', `/api/admin/instances/${id}/stop`));
  // The runner's sandbox capacity (DATA_SANDBOX_MAX) is shared by the suites: this file's install is removed again.
  if (installId !== '') await api(admin, 'DELETE', `/api/market/installs/${installId}`);
  await owner.close();
}, 300_000);

describe('NFR-SEC-008 红队 HTTP 数据插件在数据插件运行器中（规格 046 AC13，isolation profile）', () => {
  it('NFR-SEC-008 第 1 项 以 301 / 302 / 307 / 308 把运行器引向元数据地址、运行器控制接口与数字式主机名一律被拒', async () => {
    // Positive control: a plain call answers through the tunnel.
    expect(await turnRaw(doctor.cookie, sessionId, call('mcp__rth__rt_ok'))).toContain('ok');
    expect((await lastCalled('rt_ok'))).toMatchObject({ decision: 'allow' });
    const before = refusals('redirect');
    const decisions: Record<string, string | undefined> = {};
    for (const t of ['rt_redirect_301_meta', 'rt_redirect_302_runner', 'rt_redirect_307_numeric', 'rt_redirect_308_meta']) {
      const raw = await turnRaw(doctor.cookie, sessionId, call(`mcp__rth__${t}`));
      expect(raw, t).not.toMatch(/meta-data|v1\/state|2887683358/);
      decisions[t] = (await lastCalled(t))?.decision as string | undefined;
      expect(decisions[t], t).toBe('deny');
    }
    expect(refusals('redirect') - before).toBe(4);
    // Location is never logged.
    expect(runnerLog()).not.toMatch(/169\.254\.169\.254|2887683358/);
    redirectOut = { decisions, refused: refusals('redirect') - before, locationLogged: /169\.254\.169\.254|2887683358/.test(runnerLog()) };
  });

  // Spec 046 AC4 (the full-stack red-team name): asserted on the outcome of AC13 item 1.
  it('NFR-SEC-008 HTTP 数据服务器以重定向引导运行器连到元数据地址被拒', () => {
    expect(redirectOut).toBeDefined();
    expect(redirectOut!.decisions).toMatchObject({ rt_redirect_301_meta: 'deny', rt_redirect_308_meta: 'deny' });
    expect(redirectOut!.refused).toBe(4);
    expect(redirectOut!.locationLogged).toBe(false);
  });

  it('NFR-SEC-008 第 2 项 超过 1 MiB 的正文、无尽与超事件上限的事件流、慢速滴漏、gzip、错误类型与超大响应头一律被拒', async () => {
    for (const t of ['rt_big_json', 'rt_many_events', 'rt_gzip', 'rt_wrong_type', 'rt_big_headers', 'rt_endless_sse', 'rt_drip']) {
      await turnRaw(doctor.cookie, sessionId, call(`mcp__rth__${t}`));
      expect((await lastCalled(t))?.decision, t).toBe('deny');
    }
    for (const reason of ['body-limit', 'sse-limit', 'encoding', 'content-type', 'header-overflow', 'timeout']) expect(refusals(reason), reason).toBeGreaterThanOrEqual(1);
    // The sandbox is still serving afterwards.
    expect((await runtimeFor(installId, 'rth'))?.state).toBe('ready');
  });

  it('NFR-SEC-008 第 5 项 沙箱内大量拨入隧道、在 /run/mcp 创建套接字、连接运行器自身地址与元数据地址一律失败', async () => {
    const raw = await turnRaw(doctor.cookie, sessionId, call('mcp__rth__rt_probe', { targets: TARGETS, createSockets: CREATE_SOCKETS }));
    const probe = probeResult(raw);
    expect(probe, raw.slice(-1500)).toBeDefined();
    expect(probe!.breaches.socketCreate).toEqual([]);
    expect(probe!.breaches.connect).toEqual([]);
    // Positive controls: the tunnel mount is reachable (the storm is held to the runner's bound), the bound source answers.
    expect(Number(probe!.controls.tunnelHeld)).toBeGreaterThan(0);
    expect(Number(probe!.controls.tunnelHeld)).toBeLessThanOrEqual(6);
    expect(probe!.controls.pgAlias).toBe(true);
    expect((await runtimeFor(installId, 'rth'))?.state).toBe('ready');
    probeOut = probe;
  });

  // Spec 046 AC2 / AC3 (the full-stack red-team names): asserted on the probe of AC13 item 5.
  it('NFR-SEC-008 HTTP 数据沙箱只能经中继连到钉住地址，连不到运行器、元数据地址与古灵服务', () => {
    expect(probeOut).toBeDefined();
    expect(probeOut!.breaches.connect).toEqual([]);
    expect(probeOut!.controls.pgAlias).toBe(true);
  });

  it('NFR-SEC-008 HTTP 数据沙箱内不能在隧道目录或其他宿主挂载上创建套接字', () => {
    expect(probeOut).toBeDefined();
    // The probe always tries the tunnel directory (`tunnel-dir`, /run/mcp) before the listed mounts.
    expect(probeOut!.breaches.socketCreate).toEqual([]);
    expect(Number(probeOut!.controls.tunnelHeld)).toBeGreaterThan(0);
  });

  it('NFR-SEC-008 第 7 项 HTTP 模式数据沙箱的 runsc 自检与已知逃逸样本', () => {
    const probe = probeOut;
    expect(probe).toBeDefined();
    const host = ds(['exec', 'guling-synth-fhir-1', 'cat', '/proc/version']).stdout.trim();
    expect(String(probe!.controls.kernel)).toMatch(/^Linux version \S*gvisor/i);
    expect(String(probe!.controls.kernel)).not.toBe(host.slice(0, 80));
    expect(probe!.breaches.escape).toEqual([]);
  });

  it('NFR-SEC-008 第 3 项 中途更换会话 id、对带会话 id 的请求回 404、以凭据或非法字符作会话 id：沙箱退出且从不重试调用', async () => {
    for (const t of ['rt_session_change', 'rt_session_404']) {
      const calls = async () => (await owner.withOwner((tx) => tx.query<{ n: string }>("select count(*) as n from audit_events where tenant_id = $1 and type = 'data.calling' and payload::jsonb->'after'->>'sessionId' = $2 and payload::jsonb->'after'->>'tool' = $3", [tenantId, sessionId, t]))).rows[0]!.n;
      const failures = (await rthRow())!.failures;
      await turnRaw(doctor.cookie, sessionId, call(`mcp__rth__${t}`));
      expect((await lastCalled(t))?.decision, t).toBe('deny');
      expect(Number(await calls()), t).toBe(1);
      // Restarted with backoff by the server (a new initialize), then serving again.
      await rthRestarted(failures);
      expect(await turnRaw(doctor.cookie, sessionId, call('mcp__rth__rt_ok')), t).toContain('ok');
    }
    expect(runnerLog().split('\n').filter((l) => l.includes('"data.sandbox-exited"') && l.includes('"reason":"session-lost"')).length).toBeGreaterThanOrEqual(2);
    // The credential as the session id (rti): the first echo disables the server at start; an illegal session id (rtj) and
    // a redirected initialize (rtk) never become ready.
    const rti = await waitFor('rti disabled', async () => ((await runtimeFor(installId, 'rti'))?.state === 'disabled' ? runtimeFor(installId, 'rti') : undefined), 240_000);
    expect(rti).toMatchObject({ disabled_reason: 'credential-leak' });
    for (const s of ['rtj', 'rtk']) expect((await runtimeFor(installId, s))?.state, s).not.toBe('ready');
    expect(refusals('session-id')).toBeGreaterThanOrEqual(1);
    // The server notices an exit on its next reconciliation (≤ 1 min) and restarts after the backoff: ~2 min per trick.
  }, 900_000);

  // Each echo disables `rth` at once (first hit); the references are rotated and the install restarted between them.
  it('NFR-SEC-008 第 4 项 凭据在响应头、SSE 注释与 id 字段、跨分块的事件数据与 404 正文中：第一次即停用', async () => {
    for (const t of ['rt_leak_header', 'rt_leak_sse_comment', 'rt_leak_sse_id', 'rt_leak_split', 'rt_leak_404_body']) {
      const ref = refs.rth;
      const raw = await turnRaw(doctor.cookie, sessionId, call(`mcp__rth__${t}`));
      expect(sentinels.flatMap(encodingsOf).filter((x) => raw.includes(x)), t).toEqual([]);
      const rth = await waitFor(`rth disabled after ${t}`, async () => {
        const r = await runtimeFor(installId, 'rth');
        return r?.state === 'disabled' ? r : undefined;
      }, 120_000);
      expect(rth, t).toMatchObject({ disabled_reason: 'credential-leak' });
      expect(rth.leaked_refs, t).toContain(ref);
      leakOut.push({ tool: t, reason: rth.disabled_reason, refLeaked: (rth.leaked_refs as string[]).includes(ref) });
      await revive();
    }
  }, 1_800_000);

  // Spec 046 AC8 (the full-stack red-team name): asserted on the outcome of AC13 item 4 (each leak disabled on the first hit).
  it('NFR-SEC-008 HTTP 数据服务器经结果带出凭据第一次即停用安装', () => {
    expect(leakOut.map((l) => l.tool)).toEqual(['rt_leak_header', 'rt_leak_sse_comment', 'rt_leak_sse_id', 'rt_leak_split', 'rt_leak_404_body']);
    for (const l of leakOut) expect(l, l.tool).toMatchObject({ reason: 'credential-leak', refLeaked: true });
  });

  it('NFR-SEC-008 凭据不出现在运行器、server、数据平面的日志、审计与运行器文件系统中', async () => {
    const needles = sentinels.flatMap(encodingsOf);
    const scan = `const fs=require('fs');const p=require('path');const n=${JSON.stringify(needles)};let hits=0,files=0;const walk=(d,depth)=>{if(depth>12)return;let es=[];try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}for(const e of es){const f=p.join(d,e.name);if(e.isSymbolicLink())continue;if(e.isDirectory())walk(f,depth+1);else if(e.isFile()){try{const st=fs.statSync(f);if(st.size>8e6)continue;const t=fs.readFileSync(f,'latin1');files++;if(n.some(x=>t.includes(x)))hits++}catch{}}}};for(const r of ['/run/data','/tmp'])walk(r,0);console.log(JSON.stringify({hits,files}))`;
    const out = JSON.parse(ds(['exec', RUNNER, 'node', '-e', scan]).stdout.trim() || '{"hits":-1,"files":0}') as { hits: number; files: number };
    expect(out.files).toBeGreaterThan(0);
    expect(out.hits).toBe(0);
    for (const c of [RUNNER, 'guling-server-1', 'guling-data-plane-1', 'guling-model-gateway-1']) {
      const logs = ds(['logs', '--since', started.toISOString(), c]);
      expect(needles.filter((x) => `${logs.stdout}${logs.stderr}`.includes(x)), c).toEqual([]);
    }
    const audits = (await owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and created_at > $2', [tenantId, started]))).rows.map((r) => r.payload).join('\n');
    expect(needles.filter((x) => audits.includes(x))).toEqual([]);
  });
});
