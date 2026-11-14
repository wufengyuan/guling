// Spec 009 against the compose PostgreSQL: a fake kernel instance (real placeholder process, state kept in its
// instance directory) is killed; the pool restarts it in place and the sessions are resumed.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter } from '@guling/core';
import { Database } from '@guling/db';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import { localTestLauncher } from './local-launcher.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `rec-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
let app: FastifyInstance;
let deps: ServerDeps;
let db: Database;
let owner: Database;
let sim: SimModelServer;
let spaceId: string;
let tenantId: string;
let launcher: ReturnType<typeof localTestLauncher>;
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (l: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: A.code, login: l, password } });

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as { port: number };
  await new Promise((r) => s.close(r));
  return port;
}

beforeAll(async () => {
  sim = await startSimModel();
  const config = localDbConfig();
  owner = new Database(config);
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  const port = await freePort();
  launcher = localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-rec-instances-')));
  const composed = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, modelIds: ['sim-orchestrator'], workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), hitlUrl: `http://127.0.0.1:${port}`, adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    launcher,
    // Short backoff and stability window so five injected crashes fit in one test (spec 009 AC5).
    { pool: { backoffMs: [300, 300, 300], stableMs: 1000 } },
  );
  deps = composed.deps;
  db = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent', hitl: true });
  await app.listen({ port, host: '127.0.0.1' });
  const admin = cookieOf(await login(A.admin, A.password));
  tenantId = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: admin } })).json().tenantId;
  spaceId = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: admin }, payload: { name: '心内科' } })).json().id;
  await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: admin }, payload: { kernelVersion: '1.0.0' } });
  const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: admin }, payload: { login: 'dr-r', displayName: 'dr-r', password: 'doctor-password-1' } })).json();
  await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: admin }, payload: { roles: ['member'] } });
});
afterAll(async () => {
  await app?.close();
  await deps?.runtime.pool.shutdown();
  await db?.close();
  await owner?.close();
  await sim?.close();
});

const typesOf = async (sessionId: string) => (await deps.sessions.events.after(tenantId, sessionId, 0, 1000)).map((e) => e.type);
const credentialsOf = async (sessionId: string) =>
  (await owner.withOwner((tx) => tx.query<{ revoked: boolean }>('select revoked_at is not null as revoked from kernel_credentials where session_id = $1 order by created_at', [sessionId]))).rows.map((r) => r.revoked);
const auditTypes = async (sessionId: string) =>
  (await owner.withOwner((tx) => tx.query<{ type: string }>('select type from audit_events where target = $1 order by seq', [sessionId]))).rows.map((r) => r.type);

describe('REQ-SES-002 实例原地恢复（真实数据库 + 假内核进程）', () => {
  it('AC2/AC3: the session resumes with a rotated credential and an audit row; 503 while recovering; the conversation continues', async () => {
    const cookie = cookieOf(await login('dr-r', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie }, payload: { text: '[[say:第一轮]] ISO-HISTORY-MARKER' } });
    await expect.poll(() => typesOf(s.id), { timeout: 8000 }).toContain('turn.end');
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
    const instanceId = (await deps.sessions.get(await deps.tenancy.principal(tenantId, me.member.id), s.id)).instanceId;
    await launcher.channels.get(instanceId)!.kill(); // crash: process gone, instance directory kept
    await expect.poll(() => deps.sessions.isRecovering(s.id), { timeout: 5000 }).toBe(true);
    const during = await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie }, payload: { text: '恢复中' } });
    expect(during.statusCode).toBe(503);
    expect(during.json().message).toBe('内核实例正在恢复，请稍后再试');
    await expect.poll(() => typesOf(s.id), { timeout: 10000 }).toContain('session.recovered');
    expect(await credentialsOf(s.id)).toEqual([true, false]); // old revoked, new one live
    expect(await auditTypes(s.id)).toContain('session.recovered');
    // The new credential works end to end: the server-hosted guling tool accepts it and a to-do appears.
    const marker = sim.requests.length;
    await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie }, payload: { text: '[[call:mcp__guling__ask_user {"question":"恢复后提问"}]]' } });
    await expect.poll(async () => (await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie } })).json().map((a: { question: string }) => a.question), { timeout: 8000 }).toContain('恢复后提问');
    expect(JSON.stringify(sim.requests.slice(marker).map((r) => r.body.messages))).toContain('ISO-HISTORY-MARKER');
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  });

  it('AC2: a member disabled while the instance was down is not resumed: interrupted, credentials revoked, audited', async () => {
    const admin = cookieOf(await login(A.admin, A.password));
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: admin }, payload: { login: 'dr-off', displayName: 'dr-off', password: 'doctor-password-1' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: admin }, payload: { roles: ['member'] } });
    const cookie = cookieOf(await login('dr-off', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    const instanceId = (await deps.sessions.get(await deps.tenancy.principal(tenantId, m.id), s.id)).instanceId;
    expect((await app.inject({ method: 'PUT', url: `/api/admin/members/${m.id}/status`, headers: { cookie: admin }, payload: { status: 'disabled' } })).statusCode).toBe(200);
    await launcher.channels.get(instanceId)!.kill();
    await expect.poll(() => typesOf(s.id), { timeout: 10_000 }).toContain('session.interrupted');
    expect(await typesOf(s.id)).not.toContain('session.recovered');
    expect((await credentialsOf(s.id)).every(Boolean)).toBe(true);
    expect(await auditTypes(s.id)).toContain('session.interrupted');
  });

    it('AC5 fault injection: five crashes, recovery rate ≥ 95%, ready within 30 s each', async () => {
    const cookie = cookieOf(await login('dr-r', 'doctor-password-1'));
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
    const p = await deps.tenancy.principal(tenantId, me.member.id);
    const sessions: { id: string }[] = [];
    for (let i = 0; i < 4; i++) sessions.push((await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json());
    const instanceId = (await deps.sessions.get(p, sessions[0]!.id)).instanceId;
    for (const s of sessions) expect((await deps.sessions.get(p, s.id)).instanceId).toBe(instanceId);
    let atCrash = 0;
    let recovered = 0;
    const readyMs: number[] = [];
    for (let round = 0; round < 5; round++) {
      await new Promise((r) => setTimeout(r, 1100)); // past the stability window: crashes do not accumulate
      const active: { id: string }[] = [];
      for (const s of sessions) if ((await deps.sessions.get(p, s.id)).status === 'active') active.push(s);
      atCrash += active.length;
      const before = await Promise.all(active.map(async (s) => (await typesOf(s.id)).filter((t) => t === 'session.recovered').length));
      const started = Date.now();
      await launcher.channels.get(instanceId)!.kill();
      await expect.poll(() => deps.runtime.pool.isRecovering(instanceId), { timeout: 5000 }).toBe(true);
      await expect.poll(() => deps.runtime.pool.driverOf(instanceId) !== undefined, { timeout: 30_000 }).toBe(true);
      readyMs.push(Date.now() - started);
      await expect.poll(() => active.every((s) => !deps.sessions.isRecovering(s.id)), { timeout: 10_000 }).toBe(true);
      for (const [i, s] of active.entries()) if ((await typesOf(s.id)).filter((t) => t === 'session.recovered').length > before[i]!) recovered++;
    }
    expect(atCrash).toBe(20);
    expect(recovered / atCrash).toBeGreaterThanOrEqual(0.95);
    expect(Math.max(...readyMs)).toBeLessThanOrEqual(30_000);
    // Each recovered session still answers.
    for (const s of sessions) await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie }, payload: { text: '[[say:故障注入后]]' } });
    await expect.poll(async () => (await Promise.all(sessions.map((s) => typesOf(s.id)))).every((t) => t.includes('turn.end')), { timeout: 10_000 }).toBe(true);
    for (const s of sessions) await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  }, 120_000);
});
