// Shared stack for the spec 017 isolation tests: compose PostgreSQL, fake kernel, in-process data plane and a recording
// connector `rec`. Two spaces in one tenant (A: own scope, break-glass allowed; B: grants allowed) plus a second tenant.
// Synthetic data only. The audit sink can be told to fail for given event types (fault injection).
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { z } from 'zod';
import { DomainError, RateLimiter, type AuditEvent, type RunnerPool } from '@guling/core';
import { Ed25519TokenSigner } from '@guling/crypto';
import { ColumnCrypto, Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { createConnector, type CallerContext, type RunningConnector } from '@guling/mcp-kit';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices, databaseAuditSink, type PluginsRuntime } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import { localExecutor, localNonprod, localTestLauncher } from './local-launcher.ts';
import { busPorts, busRuntime, startBus, testKeys } from './tool-bus-stack.ts';

export type Res = { statusCode: number; body: string; json(): any };
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
/** Logins need at least two characters. */
export const loginOf = (name: string) => (name.length < 2 ? `dr-${name}` : name);
export const PASSWORD = 'member-password-1';
export const REC_TOOLS = ['rec_rows', 'rec_l3', 'rec_note_save', 'rec_stats'];

export interface AccessStack {
  app: FastifyInstance;
  deps: ServerDeps;
  db: Database;
  owner: Database;
  /** The server's column helper (same keyring as the composed services). */
  columns: ColumnCrypto;
  bus: Awaited<ReturnType<typeof startBus>>;
  tenantId: string;
  otherTenantId: string;
  A: string;
  B: string;
  ids: Record<string, string>;
  cookies: Record<string, string>;
  seen: { tool: string; args: Record<string, unknown>; context: CallerContext }[];
  logs: string[];
  failAudit: Set<string>;
  login(login: string, tenant?: 'main' | 'other'): Promise<string>;
  req(method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, cookie: string, payload?: unknown): Promise<Res>;
  setConfig(spaceId: string, patch: Record<string, unknown>, cookie?: string): Promise<Res>;
  session(cookie: string, spaceId: string, purpose?: string): Promise<{ id: string; instanceId: string }>;
  call(cookie: string, sessionId: string, tool: string, args?: Record<string, unknown>): Promise<string | undefined>;
  toolAudits(sessionId: string): Promise<Record<string, unknown>[]>;
  audits(type: string): Promise<{ actor: string; target: string; after: Record<string, unknown> }[]>;
  eventsOf(sessionId: string): Promise<(Record<string, unknown> & { type: string })[]>;
  sha(text: string): string;
  /** The scripted model (spec 036: what reached the model). */
  sim: SimModelServer;
  /** Spec 038: the plugin runner pool (background loops are not started in tests). */
  runnerPool: RunnerPool;
  /** Spec 024: the executor host stand-in's AGENTS.md writes (only with `executor`). */
  executorWork?: { tenantId: string; executorId: string; instructions: string }[];
  /** Kills an instance's process, keeping its directory (a crash; the pool recovers it in place). */
  crash(instanceId: string): Promise<void>;
  close(): Promise<void>;
}

/** Members: oa (owner A), ob / ob2 (owners B), x and y (members of A), aud (auditor), plus root (tenant admin). */
export async function accessStack(label: string, options: { heartbeatMs?: number; plugins?: PluginsRuntime; executor?: { perSessionModel?: boolean; recDomain?: 'in-domain' | 'external' } } = {}): Promise<AccessStack> {
  const suffix = randomUUID().slice(0, 8);
  const T = { code: `${label}-${suffix}`, admin: 'root', password: 'root-password-A1' };
  const O = { code: `${label}-o-${suffix}`, admin: 'root', password: 'root-password-O1' };
  const config = localDbConfig();
  const sim: SimModelServer = await startSimModel();
  const owner = new Database(config);
  await bootstrap(config, { tenantCode: T.code, tenantName: '授权', admin: T.admin, password: T.password });
  await bootstrap(config, { tenantCode: O.code, tenantName: '他租户', admin: O.admin, password: O.password });
  const keys = testKeys();
  const ports = await busPorts();
  const seen: AccessStack['seen'] = [];
  const connector: RunningConnector = await createConnector({
    name: 'rec',
    verifier: Ed25519TokenSigner.fromPem('data-plane', undefined, keys.dataPlane.publicPem),
    tools: [
      {
        name: 'rows',
        title: '对象列表',
        description: '按数据范围返回对象数',
        kind: 'read',
        level: 'L1',
        inputSchema: {},
        handler: (args, context) => (seen.push({ tool: 'rows', args, context }), { scope: context.scope, purpose: context.purpose, rows: context.scope === 'space' ? 12 : 4 }),
      },
      {
        name: 'l3',
        title: '含 L3 字段',
        description: '病区（L1）与姓名（L3）',
        kind: 'read',
        level: 'L3',
        fieldLevels: { ward: 'L1' },
        inputSchema: {},
        handler: (args, context) => (seen.push({ tool: 'l3', args, context }), { ward: 'C3', secret: '合成姓名甲' }),
      },
      {
        name: 'note_save',
        title: '保存备注',
        description: '写操作',
        kind: 'write',
        level: 'L1',
        inputSchema: { text: z.string().optional() },
        handler: (args, context) => (seen.push({ tool: 'note_save', args, context }), { saved: true, scope: context.scope }),
      },
      {
        name: 'stats',
        title: '统计',
        description: '可按患者句柄过滤',
        kind: 'read',
        level: 'L1',
        handleParams: { patient: 'patient' },
        inputSchema: { patient: z.string().optional() },
        handler: (args, context) => (seen.push({ tool: 'stats', args, context }), { total: 3 }),
      },
    ],
  }).listen();
  const logs: string[] = [];
  const failAudit = new Set<string>();
  const launcher = localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-access-instances-')));
  let executorHost: ReturnType<typeof localExecutor> | undefined;
  const composed = composeServices(
    { appUrl: config.appUrl },
    {
      hosts: { '1.0.0': 'local' },
      hostSecret: '',
      modelGatewayUrl: sim.url,
      workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')),
      ...busRuntime(keys, ports),
      adapterFor: () => new FakeKernelAdapter(options.executor?.perSessionModel === false ? { perSessionModel: false } : {}),
      // Spec 038 design 8: trial instances run on the nonprod stand-in; their tools go to the kernel-np listener.
      nonprod: localNonprod(launcher, { toolBusUrl: `http://127.0.0.1:${ports.mcpNonprod}/mcp`, modelGatewayUrl: sim.url }),
      // Spec 024: the executor host stand-in (tests that exercise executors pass `executor`).
      ...(options.executor === undefined ? {} : { executor: (executorHost = localExecutor(launcher, { root: mkdtempSync(join(tmpdir(), 'guling-executor-work-')) })) }),
      // Spec 038: plugin runner fakes (tests that exercise plugins pass them).
      ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    },
    (o) => void logs.push(JSON.stringify(o)),
    launcher,
    {
      audit: (db) => {
        const real = databaseAuditSink(db, (o) => void logs.push(JSON.stringify(o)));
        return {
          record: async (e: AuditEvent) => {
            if (failAudit.has(e.type)) throw new DomainError('unavailable', '审计暂不可用，操作未生效，请稍后再试');
            await real.record(e);
          },
        };
      },
    },
  );
  const deps = composed.deps;
  const db = composed.db;
  deps.loginLimiter = new RateLimiter(10_000);
  const logStream = new Writable({
    write(chunk, _enc, cb) {
      logs.push(String(chunk));
      cb();
    },
  });
  const app = await buildApp(deps, { cookieSecure: false, logLevel: 'info', logStream, ...(options.heartbeatMs ? { sseHeartbeatMs: options.heartbeatMs } : {}) });
  // Spec 024: with executors, `rec` is declared in or out of the domain and the backend `sim` is in the domain.
  const bus = await startBus(deps, keys, ports, [{ name: 'rec', url: connector.url, ...(options.executor?.recDomain === undefined ? {} : { domain: options.executor.recDomain }) }], options.executor === undefined ? {} : { backends: new Map([['sim', { egress: false }], ['cloud-sim', { egress: true }]]) });

  const login = async (l: string, tenant: 'main' | 'other' = 'main') => {
    const t = tenant === 'main' ? T : O;
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: t.code, login: l, password: l === 'root' ? t.password : PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    return cookieOf(res);
  };
  const req = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, cookie: string, payload?: unknown): Promise<Res> =>
    app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) }) as unknown as Promise<Res>;

  const admin = await login('root');
  const otherAdmin = await login('root', 'other');
  const tenantId = (await req('GET', '/api/me', admin)).json().tenantId as string;
  const otherTenantId = (await req('GET', '/api/me', otherAdmin)).json().tenantId as string;
  const ids: Record<string, string> = {};
  for (const [name, tenantRoles] of [['oa', []], ['ob', []], ['ob2', []], ['x', []], ['y', []], ['aud', ['auditor']], ['aud2', ['auditor']]] as const) {
    const m = await req('POST', '/api/admin/members', admin, { login: loginOf(name), displayName: `合成${name}`, password: PASSWORD, tenantRoles });
    expect(m.statusCode, m.body).toBe(201);
    ids[name] = m.json().id;
  }
  const other = await req('POST', '/api/admin/members', otherAdmin, { login: 'ox', displayName: '合成他租户', password: PASSWORD });
  ids.otherX = other.json().id;
  const space = async (name: string, cookie = admin) => {
    const s = (await req('POST', '/api/admin/spaces', cookie, { name })).json().id as string;
    await req('PUT', `/api/admin/spaces/${s}/kernel`, cookie, { kernelVersion: '1.0.0' });
    return s;
  };
  const A = await space('急诊科');
  const B = await space('心内科');
  const otherSpace = await space('他租户空间', otherAdmin);
  const put = (s: string, m: string, roles: string[], cookie = admin) => req('PUT', `/api/admin/spaces/${s}/members/${m}`, cookie, { roles });
  await put(A, ids.oa!, ['space_owner', 'member']);
  await put(A, ids.x!, ['member']);
  await put(A, ids.y!, ['member']);
  await put(B, ids.ob!, ['space_owner', 'member']);
  await put(B, ids.ob2!, ['space_owner', 'member']);
  await put(otherSpace, ids.otherX!, ['member'], otherAdmin);
  ids.otherSpace = otherSpace;

  const setConfig = async (spaceId: string, patch: Record<string, unknown>, cookie = admin): Promise<Res> => {
    const v = (await req('GET', `/api/admin/spaces/${spaceId}/config`, cookie)).json();
    return req('PUT', `/api/admin/spaces/${spaceId}/config`, cookie, { revision: v.revision, config: { ...v.config, ...patch } });
  };
  expect((await setConfig(A, { toolAllowlist: { member: REC_TOOLS }, defaultScope: 'own', breakGlassMaxMinutes: 60 })).statusCode).toBe(200);
  expect((await setConfig(B, { toolAllowlist: { member: REC_TOOLS, nurse: ['rec_rows', 'rec_note_save'], doctor: ['rec_l3'], space_owner: REC_TOOLS, developer: REC_TOOLS }, defaultScope: 'own', grantRequestsAllowed: true })).statusCode).toBe(200);
  expect((await setConfig(otherSpace, { toolAllowlist: { member: REC_TOOLS }, grantRequestsAllowed: true, breakGlassMaxMinutes: 0 }, otherAdmin)).statusCode).toBe(200);

  const cookies: Record<string, string> = { admin, otherAdmin };
  for (const name of ['oa', 'ob', 'ob2', 'x', 'y', 'aud', 'aud2']) cookies[name] = await login(loginOf(name));
  cookies.otherX = await login('ox', 'other');

  const eventsOf = async (sessionId: string) => (await deps.sessions.events.after(tenantId, sessionId, 0, 500)).map((e) => ({ type: e.type, ...e.payload }) as Record<string, unknown> & { type: string });
  const session = async (cookie: string, spaceId: string, purpose = 'clinical') => {
    const res = await req('POST', '/api/sessions', cookie, { spaceId, purpose });
    expect(res.statusCode, res.body).toBe(201);
    const s = res.json();
    const instanceId = (await owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [s.id]))).rows[0]!.instance_id;
    return { id: s.id as string, instanceId };
  };
  /** Has the fake kernel call one tool; returns the tool output text seen on the timeline. */
  const call = async (cookie: string, sessionId: string, tool: string, args: Record<string, unknown> = {}) => {
    const events = await eventsOf(sessionId);
    const before = events.filter((e) => e.type === 'turn.end').length;
    const seen0 = events.length;
    const sent = await req('POST', `/api/sessions/${sessionId}/messages`, cookie, { text: `[[call:mcp__guling__${tool} ${JSON.stringify(args)}]]` });
    expect(sent.statusCode, sent.body).toBe(202);
    await expect.poll(async () => (await eventsOf(sessionId)).filter((e) => e.type === 'turn.end').length, { timeout: 15_000 }).toBe(before + 1);
    // The tool output, or (for a refused call without output) the PEP's reason on the timeline.
    const fresh = () => eventsOf(sessionId).then((all) => all.slice(seen0));
    const output = (await fresh()).filter((e) => e.type === 'tool.update' && typeof e.output === 'string').at(-1)?.output as string | undefined;
    if (output !== undefined) return output;
    // A tool the session cannot see (tools/list) is never sent to the bus by the kernel.
    const decision = (await fresh()).filter((e) => e.type === 'pep.decision').at(-1);
    return decision === undefined ? undefined : String(decision.reason);
  };
  const audits = async (type: string) =>
    (await owner.withOwner((tx) => tx.query<{ actor: string; target: string; payload: string }>('select actor, target, payload from audit_events where tenant_id = $1 and type = $2 order by seq', [tenantId, type]))).rows.map((r) => ({
      actor: r.actor,
      target: r.target,
      after: JSON.parse(r.payload).after as Record<string, unknown>,
    }));
  const toolAudits = async (sessionId: string) =>
    (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where target = $1 and type = 'tool.called' order by seq", [sessionId]))).rows.map((r) => JSON.parse(r.payload).after as Record<string, unknown>);

  return {
    app,
    deps,
    runnerPool: composed.runnerPool,
    db,
    owner,
    columns: new ColumnCrypto(composed.columnKeys, composed.db),
    bus,
    tenantId,
    otherTenantId,
    A,
    B,
    ids,
    cookies,
    seen,
    logs,
    failAudit,
    login,
    req,
    setConfig,
    session,
    call,
    toolAudits,
    audits,
    eventsOf,
    sha: (text) => createHash('sha256').update(text).digest('hex'),
    sim,
    ...(executorHost === undefined ? {} : { executorWork: executorHost.written }),
    crash: async (instanceId) => void (await launcher.channels.get(instanceId)?.kill()),
    async close() {
      await bus.close();
      await app.close();
      await deps.runtime.pool.shutdown();
      await db.close();
      await owner.close();
      await connector.close();
      await sim.close();
    },
  };
}
