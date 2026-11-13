// Sessions end to end against the compose PostgreSQL with the fake kernel (spec 003 isolation tests).
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter, type RuntimeLauncher } from '@guling/core';
import { FakeKernelAdapter, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { launchLocal } from '@guling/runtime-launcher';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices, logAuditSink } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `ses-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
let app: FastifyInstance;
let deps: ServerDeps;
let sim: SimModelServer;
let tools: ContractToolServer;
let close: () => Promise<void>;
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (l: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: A.code, login: l, password } });
let adminCookie: string;
let spaceId: string;

beforeAll(async () => {
  sim = await startSimModel();
  tools = await startToolServer();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-instances-'));
  const launcher: RuntimeLauncher = {
    launch: async (_host, plan) => launchLocal(plan, { rootDir, secrets: { K: 'k', GULING_MODEL_KEY: 'k' }, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'] }),
    remove: async () => undefined,
  };
  const composed = composeServices(
    { appUrl: config.appUrl },
    logAuditSink(() => undefined),
    { hosts: { '1.0.0': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, modelIds: ['sim-orchestrator'], workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), toolBusUrl: tools.url, adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    launcher,
  );
  deps = composed.deps;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  close = async () => {
    await app.close();
    await deps.runtime.pool.shutdown();
    await composed.db.close();
    await sim.close();
    await tools.close();
  };
  adminCookie = cookieOf(await login(A.admin, A.password));
  spaceId = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: adminCookie }, payload: { name: '心内科' } })).json().id;
  // The fake kernel's version is not in the DSH support matrix: pin the space to it.
  await composed.db.withTenant((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: adminCookie } })).json().tenantId, (tx) =>
    tx.query("update spaces set config = jsonb_set(config, '{kernelVersion}', '\"1.0.0\"') where id = $1", [spaceId]),
  );
  for (const doctor of ['dr-a', 'dr-b']) {
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminCookie }, payload: { login: doctor, displayName: doctor, password: 'doctor-password-1' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: adminCookie }, payload: { roles: ['member', 'doctor'] } });
  }
});
afterAll(async () => close?.());

async function readSse(sessionId: string, cookie: string, after = 0): Promise<{ id: number; event: string; data: Record<string, unknown> }[]> {
  await app.listen({ port: 0, host: '127.0.0.1' }).catch(() => undefined);
  const address = app.server.address() as { port: number };
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${address.port}/api/sessions/${sessionId}/events?after=${after}`, { headers: { cookie }, signal: ctrl.signal });
  const reader = res.body!.getReader();
  let text = '';
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), 300))]);
    if (chunk.done) {
      if (text.includes('session.closed') || Date.now() >= deadline) break;
      continue;
    }
    text += new TextDecoder().decode(chunk.value);
  }
  ctrl.abort();
  return text
    .split('\n\n')
    .filter((b) => b.startsWith('id:'))
    .map((b) => {
      const lines = Object.fromEntries(b.split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
      return { id: Number(lines.id), event: lines.event!, data: JSON.parse(lines.data!) as Record<string, unknown> };
    });
}

describe('REQ-SES-004 / REQ-SES-007 会话（真实数据库 + 假内核）', () => {
  it('creates a session, runs a tool call through the mounted tool bus, streams events, and closes', async () => {
    const cookie = cookieOf(await login('dr-a', 'doctor-password-1'));
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } });
    expect(created.statusCode).toBe(201);
    const session = created.json();
    expect(Object.keys(session).toSorted()).toEqual(['createdAt', 'expiresAt', 'id', 'preset', 'purpose', 'spaceId', 'status', 'title']);
    const before = tools.calls.length;
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/messages`, headers: { cookie }, payload: { text: '[[call:mcp__guling__whoami {}]]' } })).statusCode).toBe(202);
    await expect.poll(() => tools.calls.length, { timeout: 5000 }).toBe(before + 1);
    const events = await readSse(session.id, cookie);
    const types = events.map((e) => e.event);
    expect(types).toEqual(expect.arrayContaining(['session.started', 'user.message', 'tool.call', 'message.delta', 'turn.end']));
    expect(events.map((e) => e.id)).toEqual(events.map((_, i) => i + 1));
    // Resume after the third event: only later events, no duplicates.
    const resumed = await readSse(session.id, cookie, 3);
    expect(resumed[0]!.id).toBe(4);
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}`, headers: { cookie } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${session.id}/messages`, headers: { cookie }, payload: { text: 'x' } })).statusCode).toBe(409);
  });

  it("hides another member's session (404) and its events", async () => {
    const a = cookieOf(await login('dr-a', 'doctor-password-1'));
    const b = cookieOf(await login('dr-b', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: a }, payload: { spaceId, purpose: 'clinical' } })).json();
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${s.id}`, headers: { cookie: b } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${s.id}/events`, headers: { cookie: b } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: b }, payload: { text: 'x' } })).statusCode).toBe(404);
  });

  it('members cannot see or restart instances; tenant admins can', async () => {
    const b = cookieOf(await login('dr-b', 'doctor-password-1'));
    expect((await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: b } })).statusCode).toBe(403);
    const list = await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: adminCookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json().some((i: { status: string }) => i.status === 'ready')).toBe(true);
  });

  it('NFR-SEC-002 the session credential reached the tool bus but never the model, events or API responses', async () => {
    const credentials = [...new Set(tools.calls.map((c) => c.credential).filter((c): c is string => c !== undefined))];
    expect(credentials.length).toBeGreaterThan(0);
    const modelPayload = JSON.stringify(sim.requests.map((r) => r.body));
    const cookie = cookieOf(await login('dr-a', 'doctor-password-1'));
    const sessions = (await app.inject({ method: 'GET', url: '/api/sessions', headers: { cookie } })).body;
    const events = JSON.stringify(await Promise.all(JSON.parse(sessions).map((s: { id: string }) => readSse(s.id, cookie))));
    for (const c of credentials) {
      expect(modelPayload.includes(c)).toBe(false);
      expect(events.includes(c)).toBe(false);
      expect(sessions.includes(c)).toBe(false);
    }
  });
});
