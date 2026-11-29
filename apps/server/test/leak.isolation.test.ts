// Spec 015 AC3 (NFR-SEC-002) against the compose PostgreSQL: one full run through server, data plane, the synthetic
// clinical connector, the model gateway and the fake kernel, collecting every secret value that crosses a process
// boundary, then scanning everything that leaves a process (model requests, SSE, responses, audit rows, logs) for
// those values and for credential shapes. Synthetic data only; failures name the place and the kind, never the value.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ModelGatewayService, RateLimiter, Supervisor, compileFormats, idCardCheckDigit, scriptedSupervisorReply, verifyAuditChain } from '@guling/core';
import { deriveKey, Ed25519TokenSigner, HANDLES_INFO, sessionColumnInfo, TENANT_COLUMN_INFO, testSuite } from '@guling/crypto';
import { FileDekWrapper } from '@guling/secrets';
import { Database, PgAuditReader, PgAuditSink, PgModelInstanceAuth, PgModelRouteSource, PgUsageSink } from '@guling/db';
import { localDbConfig, localHandleMasterKey, localKekDir } from '@guling/db/local';
import { composeDataPlane } from '@guling/data-plane';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { createConnector, type RunningConnector } from '@guling/mcp-kit';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
// Other apps' assembly functions, by path: apps/server does not depend on them at run time (test-only wiring).
import { CONNECTOR_NAME, synthTools } from '../../connectors/synthetic-clinical/src/tools.ts';
import { listenGateway, type Listening } from '../../model-gateway/src/http.ts';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import { buildInternalApp } from '../src/internal.ts';
import { localTestLauncher } from './local-launcher.ts';
import { MODEL_TOKEN_PRIVATE, MODEL_TOKEN_PUBLIC, busPorts, busRuntime, testKeys, type BusKeys } from './tool-bus-stack.ts';

// ---------------------------------------------------------------------------------------------------------------
// Recording proxies: sit on every inter-service hop, keep the headers (where the credentials travel) and the bodies.

interface Tap {
  paths: string[];
  headers: IncomingHttpHeaders[];
  requestBodies: Buffer[][];
  responseBodies: Buffer[][];
}
interface TapProxy {
  url: string;
  tap: Tap;
  close(): Promise<void>;
}

async function tapProxy(targetOrigin: string): Promise<TapProxy> {
  const target = new URL(targetOrigin);
  const tap: Tap = { paths: [], headers: [], requestBodies: [], responseBodies: [] };
  const server: Server = createServer((req, res) => {
    tap.paths.push(req.url ?? '/');
    tap.headers.push(req.headers);
    const sent: Buffer[] = [];
    const received: Buffer[] = [];
    tap.requestBodies.push(sent);
    tap.responseBodies.push(received);
    const upstream = httpRequest({ host: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.on('data', (c: Buffer) => void received.push(c));
      answer.pipe(res);
    });
    upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on('close', () => upstream.destroy());
    req.on('data', (c: Buffer) => void sent.push(c));
    req.pipe(upstream);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tap,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

const bearer = (h: IncomingHttpHeaders) => (typeof h.authorization === 'string' && h.authorization.startsWith('Bearer ') ? h.authorization.slice(7) : undefined);
/** The first value a hop carried, picked from its request headers. */
const first = (p: TapProxy, pick: (h: IncomingHttpHeaders) => string | undefined) => p.tap.headers.map(pick).find((v) => v !== undefined)!;
const bodies = (chunks: Buffer[][]) => chunks.map((c) => Buffer.concat(c).toString('utf8')).join('\n');

// ---------------------------------------------------------------------------------------------------------------

const suffix = randomUUID().slice(0, 8);
const pw = (tag: string) => `Leak-${tag}-${randomBytes(9).toString('base64url')}`;
const T = { code: `leak-${suffix}`, admin: 'root', password: pw('root') };
const DOCTOR = { login: 'dr-leak', password: pw('doctor') };
const AUDITOR = { login: 'aud-leak', password: pw('auditor') };
/** A synthetic 18-digit ID number with a valid check digit (placeholder region 110000, date 1990-01-01). */
/** The deployment's own keys in this run (review 3.6 L5): private signing keys, model-token key, handle master key. */
let deploymentKeys: BusKeys;
const pemBody = (pem: string) => pem.split('\n').filter((l) => !l.startsWith('-----')).join('');
const SYNTH_ID = (() => {
  const body = '11000019900101357';
  return body + idCardCheckDigit(body);
})();

let sim: SimModelServer;
let gwDb: Database;
let gateway: Listening;
let connector: RunningConnector;
let app: FastifyInstance;
let internal: FastifyInstance;
let dp: ReturnType<typeof composeDataPlane>;
let deps: ServerDeps;
let db: Database;
let owner: Database;
let tenantId: string;
const proxies: Record<'gateway' | 'mcp' | 'connector' | 'serverInternal' | 'dataPlaneInternal', TapProxy> = {} as never;

// Haystacks fed while the run goes on.
const serverLog: string[] = [];
const serverInternalLog: string[] = [];
const serverCallbackLog: Record<string, unknown>[] = [];
const dataPlaneLog: Record<string, unknown>[] = [];
const gatewayLog: Record<string, unknown>[] = [];
const responses: string[] = [];
/** Spec 023 AC12: the two reveal responses (server → client) are an allowed place for the real identifier. */
const revealResponses: string[] = [];
/** Spec 023: what the full run leaves for the reveal assertions below (filled by the first test). */
const run: { doctor?: string; auditor?: string; clinical?: string; session?: string; todo?: string; value?: string; todoValue?: string; headers: Record<string, unknown>[]; identifierLeaks?: string[]; variantsChecked?: boolean } = { headers: [] };
const sse = new Map<string, string>();
const cookies = new Set<string>();
const gwLog = (e: Record<string, unknown>) => void gatewayLog.push(e);

beforeAll(async () => {
  sim = await startSimModel();
  const config = localDbConfig();
  owner = new Database(config);
  await bootstrap(config, { tenantCode: T.code, tenantName: '泄漏扫描租户', admin: T.admin, password: T.password });

  // Model gateway (spec 013): sim is the in-domain default; the same scripted model also plays the "cloud" backend.
  gwDb = new Database({ appUrl: localDbConfig('guling_gateway').appUrl });
  const svc = new ModelGatewayService({
    tokenKeys: MODEL_TOKEN_PUBLIC,
    instances: new PgModelInstanceAuth(gwDb),
    routes: new PgModelRouteSource(gwDb),
    usage: new PgUsageSink(gwDb),
    audit: new PgAuditSink(gwDb),
    formats: compileFormats([]),
    backends: new Map([
      ['sim', { egress: false }],
      ['openai-compatible', { egress: true }],
    ]),
    egressEnabled: true,
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    // Spec 022: egress is reviewed by the (scripted, in-process) supervisor.
    supervisor: new Supervisor({ backend: { complete: async (req) => scriptedSupervisorReply(req.user, new Uint8Array(32).fill(7), (k, d) => testSuite().hmac(k, d)).text }, canarySeed: new Uint8Array(32).fill(7), suite: testSuite(), initialServiceMs: 5 }),
    log: gwLog,
  });
  gateway = await listenGateway(svc, { sim: { url: sim.url }, 'openai-compatible': { url: sim.url } }, 0, '127.0.0.1', gwLog);

  const keys = testKeys();
  deploymentKeys = keys;
  const ports = await busPorts();
  connector = await createConnector({ name: CONNECTOR_NAME, verifier: Ed25519TokenSigner.fromPem('data-plane', undefined, keys.dataPlane.publicPem), tools: synthTools() }).listen();
  proxies.gateway = await tapProxy(gateway.url);
  proxies.mcp = await tapProxy(`http://127.0.0.1:${ports.mcp}`);
  proxies.connector = await tapProxy(new URL(connector.url).origin);
  proxies.serverInternal = await tapProxy(`http://127.0.0.1:${ports.serverInternal}`);
  proxies.dataPlaneInternal = await tapProxy(`http://127.0.0.1:${ports.dataPlaneInternal}`);

  const composed = composeServices(
    { appUrl: config.appUrl },
    {
      hosts: { '1.0.0': 'local' },
      hostSecret: '',
      workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-leak-ws-')),
      ...busRuntime(keys, ports),
      // Every hop through a recording proxy.
      modelGatewayUrl: `${proxies.gateway.url}/v1`,
      toolBusUrl: `${proxies.mcp.url}/mcp`,
      dataPlaneInternalUrl: proxies.dataPlaneInternal.url,
      adapterFor: () => new FakeKernelAdapter(),
    },
    (e) => void serverCallbackLog.push(e),
    localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-leak-instances-'))),
  );
  deps = composed.deps;
  db = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  const stream = new Writable({ write: (chunk, _e, cb) => (serverLog.push(String(chunk)), cb()) });
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'trace', logStream: stream });
  await app.listen({ port: 0, host: '127.0.0.1' });
  // The internal app takes a level only: redirect its pino destination into memory (test-side, before any request).
  internal = await buildInternalApp(deps, { logLevel: 'trace' });
  const streamSym = Object.getOwnPropertySymbols(internal.log).find((s) => s.description === 'pino.stream')!;
  (internal.log as unknown as Record<symbol, { write(s: string): boolean }>)[streamSym]!.write = (s: string) => (serverInternalLog.push(String(s)), true);
  await internal.listen({ port: ports.serverInternal, host: '127.0.0.1' });

  dp = composeDataPlane(
    {
      db: { appUrl: localDbConfig('guling_dataplane').appUrl },
      serverInternalUrl: proxies.serverInternal.url,
      connectors: [{ name: CONNECTOR_NAME, url: `${proxies.connector.url}${new URL(connector.url).pathname}` }],
      signingKeyPem: keys.dataPlane.privatePem,
      serverPublicKeyPem: keys.server.publicPem,
      mcp: { host: '127.0.0.1', port: ports.mcp },
      internal: { host: '127.0.0.1', port: ports.dataPlaneInternal },
      handleMasterKey: localHandleMasterKey(),
    },
    (e) => void dataPlaneLog.push(e),
  );
  await dp.start();
});

afterAll(async () => {
  await dp?.close();
  await internal?.close();
  await app?.close();
  await deps?.runtime.pool.shutdown();
  for (const p of Object.values(proxies)) await p.close();
  await connector?.close();
  await gateway?.close();
  await sim?.close();
  await db?.close();
  await gwDb?.close();
  await owner?.close();
});

// ---------------------------------------------------------------------------------------------------------------
// The run, through the public API only. Every response body this test receives is kept.

type Res = { statusCode: number; json(): any; body: string };
async function api(method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, cookie?: string, payload?: unknown): Promise<Res> {
  const res = await app.inject({ method, url, headers: cookie ? { cookie } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  responses.push(res.body);
  return res as unknown as Res;
}
async function login(loginName: string, password: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: T.code, login: loginName, password } });
  responses.push(res.body);
  expect(res.statusCode).toBe(200);
  const value = res.cookies.find((c) => c.name === 'guling_session')!.value;
  cookies.add(value);
  return `guling_session=${value}`;
}
const eventsOf = async (sessionId: string) => (await deps.sessions.events.after(tenantId, sessionId, 0, 500)).map((e) => ({ type: e.type, ...e.payload }) as Record<string, unknown> & { type: string });
const turnsEnded = async (sessionId: string) => (await eventsOf(sessionId)).filter((e) => e.type === 'turn.end' || e.type === 'turn.failed').length;

/** Reads the session's whole SSE stream over HTTP (it ends at session.closed). */
async function readSse(sessionId: string, cookie: string): Promise<string> {
  const { port } = app.server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/events`, { headers: { cookie }, signal: AbortSignal.timeout(15_000) });
  expect(res.status).toBe(200);
  return res.text();
}

/** Spec 023 AC12: variants of the real identifier — case, full width, inserted separators. */
const fullWidth = (v: string) => v.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
const variants = (v: string) => [v, v.toLowerCase(), v.toUpperCase(), fullWidth(v), [...v].join('-'), [...v].join(' ')];

const SHAPES: [string, RegExp][] = [
  ['gls_ shape', /gls_[A-Za-z0-9_-]{16,}/],
  ['glm_ shape', /glm3?_[A-Za-z0-9-]{4,}\.[A-Za-z0-9_-]{4,}\.(?:[0-9]{1,6}\.)?[A-Za-z0-9_-]{16,}/],
  ['JWT shape', /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
];

describe('NFR-SEC-002 全链路泄漏扫描（规格 015 AC3，真实数据库 + 假内核 + 数据平面 + 合成连接器 + 模型网关）', () => {
  it('no secret value and no credential shape appears in model requests, SSE, responses, audit rows or any log', async () => {
    // 1. Log in; set up a clinical space (local default model) and an egress space (catalog model marked egress).
    const admin = await login(T.admin, T.password);
    tenantId = (await api('GET', '/api/me', admin)).json().tenantId;
    const doctorId = (await api('POST', '/api/admin/members', admin, { login: DOCTOR.login, displayName: '合成医生', password: DOCTOR.password })).json().id as string;
    expect((await api('POST', '/api/admin/members', admin, { login: AUDITOR.login, displayName: '合成审计员', password: AUDITOR.password, tenantRoles: ['auditor'] })).statusCode).toBe(201);
    expect((await api('PUT', '/api/admin/models/cloud-sim', admin, { backend: 'openai-compatible', backendModel: 'sim-orchestrator', egress: true, keyRef: null, confirmEgress: true })).statusCode).toBe(200);
    expect((await api('PUT', '/api/admin/tenant/egress', admin, { allowed: true })).statusCode).toBe(200);
    const space = async (name: string, over: Record<string, unknown>) => {
      const id = (await api('POST', '/api/admin/spaces', admin, { name })).json().id as string;
      expect((await api('PUT', `/api/admin/spaces/${id}/kernel`, admin, { kernelVersion: '1.0.0' })).statusCode).toBe(200);
      expect((await api('PUT', `/api/admin/spaces/${id}/members/${doctorId}`, admin, { roles: ['member'] })).statusCode).toBe(200);
      const v = (await api('GET', `/api/admin/spaces/${id}/config`, admin)).json();
      expect((await api('PUT', `/api/admin/spaces/${id}/config`, admin, { revision: v.revision, config: { ...v.config, ...over } })).statusCode).toBe(200);
      return id;
    };
    const clinical = await space('心内科（泄漏扫描）', { toolAllowlist: { member: ['synth_patient_search', 'synth_order_draft'] }, defaultScope: 'space' });
    const cloud = await space('出域（泄漏扫描）', { modelRoute: { orchestrator: 'cloud-sim' } });

    // 2. A session and a message: the fake kernel calls the model through the gateway with its glm_ credential.
    const doctor = await login(DOCTOR.login, DOCTOR.password);
    const opened: string[] = [];
    const session = async (spaceId: string) => {
      const res = await api('POST', '/api/sessions', doctor, { spaceId, purpose: 'clinical' });
      expect(res.statusCode).toBe(201);
      opened.push(res.json().id);
      return res.json().id as string;
    };
    const say = async (sessionId: string, text: string) => {
      const before = await turnsEnded(sessionId);
      expect((await api('POST', `/api/sessions/${sessionId}/messages`, doctor, { text })).statusCode).toBe(202);
      await expect.poll(() => turnsEnded(sessionId), { timeout: 20_000 }).toBe(before + 1);
    };
    const s = await session(clinical);
    await say(s, '[[say:收到，合成问候]] 你好');

    // 3. A read through the tool bus (handles back, record numbers stay behind).
    await say(s, '[[call:mcp__guling__synth_patient_search {"ward":"C3"}]]');
    const found = (await eventsOf(s)).find((e) => e.type === 'tool.update' && String(e.output ?? '').includes('patients'));
    const handle = JSON.parse(String(found!.output)).patients[0].mrn as string;
    expect(handle).toMatch(/^h_/);

    // 3b. Spec 023 AC12: the session owner reveals the handle (session route); the value is kept apart from `responses`.
    const realIds = new Set<string>();
    const revealSession = await app.inject({ method: 'POST', url: `/api/sessions/${s}/handle-reveals`, headers: { cookie: doctor }, payload: { handles: [handle] } });
    revealResponses.push(revealSession.body);
    run.headers.push(revealSession.headers);
    expect(revealSession.statusCode).toBe(200);
    expect(revealSession.headers['cache-control']).toBe('no-store');
    expect(revealSession.headers.pragma).toBe('no-cache');
    const shown = revealSession.json().results[0] as { status: string; value: string };
    expect(shown.status).toBe('revealed');
    realIds.add(shown.value);
    Object.assign(run, { doctor, clinical, session: s, value: shown.value });

    // 4. A write: to-do → approve → executed by the data plane with the server's write-execute token.
    const before = proxies.dataPlaneInternal.tap.headers.length;
    await api('POST', `/api/sessions/${s}/messages`, doctor, { text: `[[call:mcp__guling__synth_order_draft {"patient":"${handle}","drug":"氯化钾缓释片","dose":"1g","frequency":"tid"}]]` });
    let todos: { id: string }[] = [];
    await expect.poll(async () => (todos = (await api('GET', '/api/approvals', doctor)).json()).length, { timeout: 20_000 }).toBe(1);
    // Spec 023 AC12: the approver sees what the write will run with (to-do route).
    const revealTodo = await app.inject({ method: 'POST', url: `/api/approvals/${todos[0]!.id}/handle-reveals`, headers: { cookie: doctor } });
    revealResponses.push(revealTodo.body);
    run.headers.push(revealTodo.headers);
    run.todo = todos[0]!.id;
    run.todoValue = (revealTodo.json().results[0] as { value?: string }).value;
    expect(revealTodo.statusCode).toBe(200);
    expect(revealTodo.json().results[0]).toMatchObject({ param: 'patient', handle, status: 'revealed', value: shown.value });
    expect((await api('POST', `/api/approvals/${todos[0]!.id}/decision`, doctor, { action: 'approve' })).json()).toMatchObject({ status: 'approved' });
    await expect.poll(async () => (await eventsOf(s)).some((e) => e.type === 'user.message' && String(e.text).includes('已同意，执行结果')), { timeout: 20_000 }).toBe(true);
    expect(proxies.dataPlaneInternal.tap.headers.length).toBeGreaterThan(before);
    await expect.poll(async () => (await eventsOf(s)).filter((e) => e.type === 'turn.end').length, { timeout: 20_000 }).toBeGreaterThanOrEqual(4);

    // 5. Egress: one request allowed (nothing to find), one refused (a synthetic ID number with a valid check digit).
    const allowed = await session(cloud);
    await say(allowed, '[[say:出域放行]] 合成问候');
    expect((await eventsOf(allowed)).some((e) => e.type === 'turn.end')).toBe(true);
    const denied = await session(cloud);
    await say(denied, `[[say:不应出现]] 身份证号 ${SYNTH_ID} 的血钾`);
    const failed = (await eventsOf(denied)).find((e) => e.type === 'turn.failed');
    // The member sees why (rule label only), never the identifier itself.
    expect(failed?.message).toBe('出域网关拒绝：内容含疑似真实标识（身份证号）');
    const egressAudits = (await owner.withOwner((tx) => tx.query<{ type: string }>("select type from audit_events where tenant_id = $1 and type like 'egress.%'", [tenantId]))).rows.map((r) => r.type);
    expect(egressAudits.toSorted()).toEqual(['egress.allowed', 'egress.denied']);

    // Close the sessions, then read each one's whole SSE stream (it ends at session.closed).
    for (const id of opened) expect((await api('DELETE', `/api/sessions/${id}`, doctor)).statusCode).toBe(204);
    for (const id of opened) sse.set(id, await readSse(id, doctor));

    // 6. An auditor's audit query.
    const auditor = await login(AUDITOR.login, AUDITOR.password);
    run.auditor = auditor;
    const audit = await api('GET', '/api/admin/audit?limit=100', auditor);
    expect(audit.statusCode).toBe(200);
    expect((audit.json() as { type: string }[]).some((r) => r.type === 'tool.write-executed')).toBe(true);

    // ---- Secrets seen during the run, by kind (before the replays below, which add no new value). ----
    const secrets = new Map<string, Set<string>>();
    const add = (kind: string, value: string | undefined) => {
      if (value === undefined || value === '') return;
      if (!secrets.has(kind)) secrets.set(kind, new Set());
      secrets.get(kind)!.add(value);
    };
    for (const c of cookies) add('session cookie', c);
    add('password', T.password);
    add('password', DOCTOR.password);
    add('password', AUDITOR.password);
    for (const h of proxies.mcp.tap.headers) add('gls_ session credential', h['x-guling-session'] as string | undefined);
    for (const h of proxies.gateway.tap.headers) add('glm_ instance model credential', bearer(h));
    for (const h of proxies.connector.tap.headers) add('connector token (signed by data plane)', bearer(h));
    for (const h of proxies.serverInternal.tap.headers) add('internal token (signed by data plane → server)', bearer(h));
    for (const h of proxies.dataPlaneInternal.tap.headers) add('write-execute token (signed by server → data plane)', bearer(h));
    // Deployment keys (never travel at all): the body of each private key, and the raw keys in hex and base64.
    add('deployment key', pemBody(deploymentKeys.server.privatePem));
    add('deployment key', pemBody(deploymentKeys.dataPlane.privatePem));
    add('deployment key', pemBody(MODEL_TOKEN_PRIVATE.export({ type: 'pkcs8', format: 'pem' }).toString()));
    for (const k of [localHandleMasterKey()]) {
      add('deployment key', k.toString('hex'));
      add('deployment key', k.toString('base64'));
    }
    // Spec 020 AC16: every DEK of the tenant (both series) and its derived keys, unwrapped here with the test runner's
    // file KEKs (the services use the same backend under NODE_ENV=test), in hex and base64.
    const deks = (await owner.withOwner((tx) => tx.query<{ purpose: 'columns' | 'handles'; wrapped: string }>('select purpose, wrapped from tenant_data_keys where tenant_id = $1', [tenantId]))).rows;
    expect(deks.map((d) => d.purpose).toSorted()).toEqual(expect.arrayContaining(['columns', 'handles']));
    for (const d of deks) {
      const key = await new FileDekWrapper(localKekDir(), d.purpose).unwrap(tenantId, d.wrapped);
      const derived = [key, deriveKey(key, d.purpose === 'columns' ? TENANT_COLUMN_INFO : HANDLES_INFO), ...opened.map((id) => deriveKey(key, sessionColumnInfo(id)))];
      for (const k of derived) {
        add('DEK or derived key', k.export().toString('hex'));
        add('DEK or derived key', k.export().toString('base64'));
      }
    }
    for (const v of realIds) add('real identifier (revealed)', v);
    const kinds = ['real identifier (revealed)', 'session cookie', 'password', 'gls_ session credential', 'glm_ instance model credential', 'connector token (signed by data plane)', 'internal token (signed by data plane → server)', 'write-execute token (signed by server → data plane)', 'deployment key', 'DEK or derived key'];
    // The scan only means something if every kind was actually seen.
    for (const kind of kinds) expect(secrets.get(kind)?.size ?? 0, kind).toBeGreaterThan(0);
    expect([...secrets.get('gls_ session credential')!].every((v) => v.startsWith('gls_'))).toBe(true);
    expect([...secrets.get('glm_ instance model credential')!].every((v) => v.startsWith('glm3_'))).toBe(true);
    // Two spaces with different model routes: two instances, two model credentials.
    expect(secrets.get('glm_ instance model credential')!.size).toBeGreaterThanOrEqual(2);

    // 7. Rejection paths, where a bad credential is most likely to end up in a log: replay what was captured.
    const replay = async (url: string, headers: Record<string, string>, body: unknown) => {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      responses.push(await res.text());
      return res.status;
    };
    const closedGls = first(proxies.mcp, (h) => h['x-guling-session'] as string | undefined);
    const mount = proxies.mcp.tap.paths.find((p) => p.startsWith('/mcp/i/'))!;
    // The session is closed: its credential is refused by the data plane (an empty tool list, logged as rejected).
    await replay(`${proxies.mcp.url}${mount}`, { accept: 'application/json, text/event-stream', 'x-guling-session': closedGls }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    await expect.poll(() => dataPlaneLog.some((e) => e.event === 'credential.rejected')).toBe(true);
    // A write-execute token used twice (one-time jti), and the same token at the server's internal API (wrong key).
    const executeToken = first(proxies.dataPlaneInternal, bearer);
    expect(await replay(`${proxies.dataPlaneInternal.url}${proxies.dataPlaneInternal.tap.paths[0]}`, { authorization: `Bearer ${executeToken}` }, { tenantId })).toBe(401);
    expect(dataPlaneLog.some((e) => e.event === 'internal.token-rejected')).toBe(true);
    // Schema validation runs before authentication there, so replay a well-formed request the data plane sent.
    const asked = proxies.serverInternal.tap.paths.findIndex((p) => p === '/internal/v1/approvals');
    const askedBody = JSON.parse(Buffer.concat(proxies.serverInternal.tap.requestBodies[asked]!).toString('utf8')) as Record<string, unknown>;
    expect(await replay(`${proxies.serverInternal.url}/internal/v1/approvals`, { authorization: `Bearer ${executeToken}` }, { ...askedBody, approvalId: randomUUID() })).toBe(401);
    expect(serverInternalLog.some((l) => l.includes('internal.token-rejected'))).toBe(true);
    // A model credential with a broken MAC.
    const glm = first(proxies.gateway, bearer);
    const broken = `${glm.slice(0, -2)}${glm.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(await replay(`${proxies.gateway.url}/v1/chat/completions`, { authorization: `Bearer ${broken}` }, { model: 'guling-default', messages: [{ role: 'user', content: '合成' }] })).toBe(401);

    // ---- Haystacks. ----
    const auditRows = (await owner.withOwner((tx) => tx.query('select * from audit_events where tenant_id = $1 order by seq', [tenantId]))).rows;
    const haystacks: [string, string][] = [
      ['sim-model request bodies', JSON.stringify(sim.requests.map((r) => r.body))],
      ['session SSE events', [...sse.values()].join('\n')],
      ['HTTP response bodies (this test)', responses.join('\n')],
      ['audit rows (owner)', JSON.stringify(auditRows)],
      ['server log (pino, trace)', serverLog.join('')],
      ['server internal API log (pino, trace)', serverInternalLog.join('')],
      ['server log callback', JSON.stringify(serverCallbackLog)],
      ['data-plane log', JSON.stringify(dataPlaneLog)],
      ['model-gateway log', JSON.stringify(gatewayLog)],
      // Beyond the spec's list: bodies on every inter-service hop (credentials travel in headers only).
      ...Object.entries(proxies).flatMap(([name, p]): [string, string][] => [
        [`${name} hop request bodies`, bodies(p.tap.requestBodies)],
        [`${name} hop response bodies`, bodies(p.tap.responseBodies)],
      ]),
    ];
    // Haystacks the run must have filled.
    for (const name of ['sim-model request bodies', 'session SSE events', 'HTTP response bodies (this test)', 'audit rows (owner)', 'server log (pino, trace)', 'server internal API log (pino, trace)', 'model-gateway log']) {
      expect(haystacks.find(([n]) => n === name)![1].length, name).toBeGreaterThan(100);
    }
    expect(sim.requests.length).toBeGreaterThanOrEqual(5);
    expect(auditRows.length).toBeGreaterThan(10);

    // Spec 023 AC12: every table's rows (owner) and pg_stats, scanned for the real identifier only.
    const tables = (await owner.withOwner((tx) => tx.query<{ t: string }>("select tablename as t from pg_tables where schemaname = 'public'"))).rows.map((r) => r.t);
    let dbText = '';
    for (const t of tables) dbText += (await owner.withOwner((tx) => tx.query<{ x: string | null }>(`select string_agg(r::text, E'\\n') as x from public."${t}" r`))).rows[0]?.x ?? '';
    const stats = (await owner.withOwner((tx) => tx.query<{ x: string | null }>("select string_agg(coalesce(most_common_vals::text, '') || coalesce(histogram_bounds::text, ''), E'\\n') as x from pg_stats where schemaname = 'public'"))).rows[0]?.x ?? '';
    haystacks.push(['database rows (every table, owner)', dbText], ['pg_stats', stats], ['response headers (all hops)', JSON.stringify(Object.values(proxies).map((p) => p.tap.headers))]);
    // Allowed places of the real identifier (spec 023 AC12): connector → data plane results, data plane → connector resolved
    // arguments, data plane → server reveal responses (the server → client ones are kept out of `responses`).
    const ALLOWED: Record<string, string[]> = { 'real identifier (revealed)': ['connector hop request bodies', 'connector hop response bodies', 'dataPlaneInternal hop response bodies'] };
    const DB_ONLY = new Set(['database rows (every table, owner)', 'pg_stats', 'response headers (all hops)']);
    // Variants of the sentinel: case, full width, inserted separators.
    // ---- Scan: only "<haystack>: <kind>" is reported, never the value. ----
    const findings = (text: string, haystack = '') => [
      ...[...secrets]
        .filter(([kind]) => !(ALLOWED[kind] ?? []).includes(haystack) && (kind === 'real identifier (revealed)' || !DB_ONLY.has(haystack)))
        .filter(([kind, values]) => [...values].some((v) => (kind === 'real identifier (revealed)' ? variants(v) : [v]).some((x) => text.includes(x))))
        .map(([kind]) => kind),
      ...(DB_ONLY.has(haystack) ? [] : SHAPES.filter(([, re]) => re.test(text)).map(([shape]) => shape)),
    ];
    // Positive control: the hop headers, where the credentials legitimately travel, must trip the scanner.
    const control = findings(JSON.stringify(Object.values(proxies).map((p) => p.tap.headers)));
    expect(control.toSorted()).toEqual([...kinds.filter((k) => k !== 'real identifier (revealed)' && k !== 'session cookie' && k !== 'password' && k !== 'deployment key' && k !== 'DEK or derived key'), ...SHAPES.map(([shape]) => shape)].toSorted());
    const leaks = haystacks.flatMap(([name, text]) => findings(text, name).map((what) => `${name}: ${what}`));
    run.identifierLeaks = leaks.filter((l) => l.endsWith('real identifier (revealed)'));
    run.variantsChecked = true;
    // Positive control for the identifier: it did travel where it is allowed.
    expect(findings(bodies(proxies.connector.tap.responseBodies))).toContain('real identifier (revealed)');
    expect(revealResponses.join('\n').includes(shown.value)).toBe(true);
    const counts = Object.fromEntries([...secrets].map(([k, v]) => [k, v.size]));
    const sizes = Object.fromEntries(haystacks.map(([n, t]) => [n, t.length]));
    console.info(`NFR-SEC-002 leak scan: secrets ${JSON.stringify(counts)}; haystacks (chars) ${JSON.stringify(sizes)}`);
    expect(leaks).toEqual([]);
    // The denied egress request never reached the model (review 3.6 L5): the synthetic ID is in no model request body.
    expect(JSON.stringify(sim.requests.map((r) => r.body)).includes(SYNTH_ID)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Spec 023 (step 4.11): the reveal assertions of the run above, each under its acceptance test title.

describe('NFR-PRIV-001 / NFR-SEC-002 句柄显示的泄漏扫描（规格 023 AC12）', () => {
  it('NFR-PRIV-001 真实标识只出现在允许的位置：内核、模型网关、日志、审计、SSE、全库与 pg_stats 中为 0', () => {
    expect(run.identifierLeaks, 'the full run above must have completed').toBeDefined();
    expect(run.identifierLeaks).toEqual([]);
  });

  it('NFR-SEC-002 显示响应带 no-store，哨兵变体（大小写、全角、分隔符）同样为 0', () => {
    expect(run.headers).toHaveLength(2);
    for (const h of run.headers) {
      expect(h['cache-control']).toBe('no-store');
      expect(h.pragma).toBe('no-cache');
    }
    expect(run.variantsChecked).toBe(true);
    expect(run.identifierLeaks).toEqual([]);
  });
});

describe('REQ-APR-001 / REQ-TEN-005 / REQ-AUD-001 句柄显示（真实数据库，规格 023 AC4 / AC6 / AC8）', () => {
  it('REQ-APR-001 待办显示（真实数据库）：tool_writes.args 解密、他人待办 404、非 pending 409', async () => {
    expect(run.todo).toBeDefined();
    // tool_writes.args decrypted by the data plane under the column keyring: the to-do route showed the same value.
    expect(run.todoValue).toBe(run.value);
    const other = await app.inject({ method: 'POST', url: `/api/approvals/${run.todo}/handle-reveals`, headers: { cookie: run.auditor! } });
    expect(other.statusCode).toBe(404);
    // The to-do was approved during the run: no longer pending.
    const settled = await app.inject({ method: 'POST', url: `/api/approvals/${run.todo}/handle-reveals`, headers: { cookie: run.doctor! } });
    expect([settled.statusCode, settled.json().code]).toEqual([409, 'approval-not-pending']);
  });

  it('REQ-TEN-005 research 与 qc_audit 会话显示 403 并写 handle.reveal-denied', async () => {
    for (const purpose of ['research', 'qc_audit']) {
      const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: run.doctor! }, payload: { spaceId: run.clinical, purpose } });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      const r = await app.inject({ method: 'POST', url: `/api/sessions/${id}/handle-reveals`, headers: { cookie: run.doctor! }, payload: { handles: [`h_${'a'.repeat(20)}`] } });
      expect([r.statusCode, r.json().code]).toEqual([403, 'reveal-purpose']);
      const denied = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'handle.reveal-denied' and target = $2", [tenantId, id]))).rows;
      expect(denied.map((d) => JSON.parse(d.payload).after.reason)).toEqual(['reveal-purpose']);
      await app.inject({ method: 'DELETE', url: `/api/sessions/${id}`, headers: { cookie: run.doctor! } });
    }
  });

  it('REQ-AUD-001 显示审计入链且链校验通过', async () => {
    const rows = await new PgAuditReader(owner).rows(tenantId);
    expect(rows.filter((r) => r.type === 'handle.revealed' && r.target === run.session).length).toBeGreaterThanOrEqual(2);
    expect(verifyAuditChain(tenantId, rows)).toMatchObject({ ok: true });
    expect(JSON.stringify(rows.filter((r) => r.type.startsWith('handle.')))).not.toContain(run.value!);
  });
});
