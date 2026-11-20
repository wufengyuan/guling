// Sessions end to end against the compose PostgreSQL with the fake kernel (spec 003 isolation tests).
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter, type RuntimeLauncher } from '@guling/core';
import { FakeKernelAdapter, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import type { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';
import { localTestLauncher } from './local-launcher.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `ses-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
const B = { code: `ses-b-${suffix}`, admin: 'root', password: 'root-password-B1' };
let app: FastifyInstance;
let deps: ServerDeps;
let sim: SimModelServer;
let tools: ContractToolServer;
let close: () => Promise<void>;
let composedDb: Database;
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (l: string, password: string, tenantCode = A.code) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } });
let adminCookie: string;
let spaceId: string;

beforeAll(async () => {
  sim = await startSimModel();
  tools = await startToolServer();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  await bootstrap(config, { tenantCode: B.code, tenantName: 'B', admin: B.admin, password: B.password });
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-instances-'));
  const launcher: RuntimeLauncher = localTestLauncher(rootDir);
  const composed = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local', '1.0.1': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), ...busRuntime(testKeys(), { mcp: 1, mcpNonprod: 1, dataPlaneInternal: 1, serverInternal: 1 }), toolBusUrl: tools.url, adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    launcher,
  );
  deps = composed.deps;
  composedDb = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent', sseHeartbeatMs: 150 });
  close = async () => {
    await app.close();
    await deps.runtime.pool.shutdown();
    await composed.db.close();
    await sim.close();
    await tools.close();
  };
  adminCookie = cookieOf(await login(A.admin, A.password));
  spaceId = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: adminCookie }, payload: { name: '心内科' } })).json().id;
  // The fake kernel's versions are configured as runtime hosts: pin the space through the admin API.
  expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: adminCookie }, payload: { kernelVersion: '1.0.0' } })).statusCode).toBe(200);
  for (const doctor of ['dr-a', 'dr-b']) {
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminCookie }, payload: { login: doctor, displayName: doctor, password: 'doctor-password-1' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: adminCookie }, payload: { roles: ['member', 'doctor'] } });
  }
});
afterAll(async () => close?.());

async function readSse(sessionId: string, cookie: string, after = 0, headers: Record<string, string> = {}): Promise<{ id: number; event: string; data: Record<string, unknown> }[]> {
  await app.listen({ port: 0, host: '127.0.0.1' }).catch(() => undefined);
  const address = app.server.address() as { port: number };
  const ctrl = new AbortController();
  const res = await fetch(`http://127.0.0.1:${address.port}/api/sessions/${sessionId}/events?after=${after}`, { headers: { cookie, ...headers }, signal: ctrl.signal });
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
    expect(Object.keys(session).toSorted()).toEqual(['breakGlass', 'breakGlassUsed', 'createdAt', 'domainOnly', 'expiresAt', 'id', 'instanceClass', 'kind', 'preset', 'presetRevision', 'presetTitle', 'purpose', 'spaceId', 'status', 'title', 'trial']);
    expect([session.breakGlass, session.breakGlassUsed]).toEqual([null, false]);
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

  it('members cannot see or restart instances; a tenant admin restart drains the instance', async () => {
    const b = cookieOf(await login('dr-b', 'doctor-password-1'));
    expect((await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: b } })).statusCode).toBe(403);
    const list = await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: adminCookie } });
    expect(list.statusCode).toBe(200);
    const ready = list.json().instances.find((i: { status: string }) => i.status === 'ready') as { id: string };
    expect(ready).toBeDefined();
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${ready.id}/restart`, headers: { cookie: b } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${ready.id}/restart`, headers: { cookie: adminCookie } })).statusCode).toBe(204);
    const after = (await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: adminCookie } })).json().instances as { id: string; status: string }[];
    expect(['draining', 'stopped']).toContain(after.find((i) => i.id === ready.id)?.status);
  });

  it('cross-tenant: tenant B sees none of tenant A sessions, events, instances or instruction texts', async () => {
    const a = cookieOf(await login('dr-a', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: a }, payload: { spaceId, purpose: 'clinical' } })).json();
    const bAdmin = cookieOf(await login(B.admin, B.password, B.code));
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${s.id}`, headers: { cookie: bAdmin } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${s.id}/events`, headers: { cookie: bAdmin } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie: bAdmin } })).statusCode).toBe(404);
    const tenantA = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: adminCookie } })).json().tenantId as string;
    const instancesA = await deps.runtime.pool.list(tenantA);
    expect(instancesA.length).toBeGreaterThan(0);
    const listB = (await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: bAdmin } })).json().instances as { id: string }[];
    expect(listB.filter((i) => instancesA.some((x) => x.id === i.id))).toEqual([]);
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${instancesA[0]!.id}/restart`, headers: { cookie: bAdmin } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: bAdmin }, payload: { kernelVersion: '1.0.1' } })).statusCode).toBeOneOf([403, 404]);
    await app.inject({ method: 'PUT', url: `/api/instructions/space/${spaceId}`, headers: { cookie: adminCookie }, payload: { content: '输出使用 SOAP 格式' } });
    expect((await app.inject({ method: 'PUT', url: `/api/instructions/space/${spaceId}`, headers: { cookie: bAdmin }, payload: { content: '篡改' } })).statusCode).toBeOneOf([403, 404]);
    expect((await app.inject({ method: 'GET', url: `/api/instructions/space/${spaceId}`, headers: { cookie: bAdmin } })).statusCode).toBeOneOf([403, 404]);
    expect((await app.inject({ method: 'GET', url: `/api/instructions/space/${spaceId}`, headers: { cookie: adminCookie } })).json().content).toBe('输出使用 SOAP 格式');
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie: a } });
  });

  it('AC7 resumes from the Last-Event-ID header, rejects a malformed one, and never exposes the kernel session id', async () => {
    const cookie = cookieOf(await login('dr-a', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie }, payload: { text: '[[say:续传]]' } });
    const all = await readSse(s.id, cookie);
    expect(all.length).toBeGreaterThan(2);
    const resumed = await readSse(s.id, cookie, 0, { 'last-event-id': '2' });
    expect(resumed[0]!.id).toBe(3);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${s.id}/events`, headers: { cookie, 'last-event-id': '1e999' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${s.id}/events?after=-1`, headers: { cookie } })).statusCode).toBe(400);
    const tenantA = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json().tenantId as string;
    const kernelId = (await composedDb.withTenant(tenantA, async (tx) => (await tx.query<{ k: string }>('select kernel_session_id as k from sessions where id = $1', [s.id])).rows[0]))?.k;
    expect(kernelId).toBeTruthy();
    expect(JSON.stringify(all).includes(kernelId!)).toBe(false);
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  });

  it('a suspended space refuses new messages (403); a disabled member is logged out (401) and the sweeper closes the session', async () => {
    const space2 = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: adminCookie }, payload: { name: `暂停-${suffix}` } })).json().id as string;
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${space2}/kernel`, headers: { cookie: adminCookie }, payload: { kernelVersion: '1.0.0' } });
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminCookie }, payload: { login: 'dr-c', displayName: 'dr-c', password: 'doctor-password-1' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${space2}/members/${m.id}`, headers: { cookie: adminCookie }, payload: { roles: ['member'] } });
    const c = cookieOf(await login('dr-c', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: c }, payload: { spaceId: space2, purpose: 'clinical' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${space2}/status`, headers: { cookie: adminCookie }, payload: { status: 'disabled' } });
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: c }, payload: { text: 'x' } })).statusCode).toBe(403);
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${space2}/status`, headers: { cookie: adminCookie }, payload: { status: 'active' } });
    await app.inject({ method: 'PUT', url: `/api/admin/members/${m.id}/status`, headers: { cookie: adminCookie }, payload: { status: 'disabled' } });
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${s.id}`, headers: { cookie: c } })).statusCode).toBe(401);
    expect(await deps.sessions.sweep(1000)).toBeGreaterThanOrEqual(1);
    const tenantA = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: adminCookie } })).json().tenantId as string;
    const stored = await composedDb.withTenant(tenantA, async (tx) => (await tx.query<{ status: string }>('select status from sessions where id = $1', [s.id])).rows[0]);
    expect(stored?.status).toBe('closed');
  });

  it('an open event stream ends once its member is disabled (heartbeat re-check)', async () => {
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: adminCookie }, payload: { login: 'dr-e', displayName: 'dr-e', password: 'doctor-password-1' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: adminCookie }, payload: { roles: ['member'] } });
    const cookie = cookieOf(await login('dr-e', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    await app.listen({ port: 0, host: '127.0.0.1' }).catch(() => undefined);
    const { port } = app.server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${s.id}/events`, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
    const reader = res.body!.getReader();
    await reader.read(); // stream is open
    await app.inject({ method: 'PUT', url: `/api/admin/members/${m.id}/status`, headers: { cookie: adminCookie }, payload: { status: 'disabled' } });
    let done = false;
    while (!done) done = (await reader.read()).done;
    expect(done).toBe(true);
  });

  it('AC8 switching the space kernel refuses unknown versions and members, and drains the old route', async () => {
    const b = cookieOf(await login('dr-b', 'doctor-password-1'));
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: adminCookie }, payload: { kernelVersion: '9.9.9' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: b }, payload: { kernelVersion: '1.0.1' } })).statusCode).toBe(403);
    const a = cookieOf(await login('dr-a', 'doctor-password-1'));
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: a }, payload: { spaceId, purpose: 'clinical' } })).json();
    const tenantA = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: adminCookie } })).json().tenantId as string;
    const oldReady = (await deps.runtime.pool.list(tenantA)).filter((i) => i.status === 'ready' && i.kernelVersion === '1.0.0').map((i) => i.id);
    expect(oldReady.length).toBeGreaterThan(0);
    // Move every space off 1.0.0: no route maps to the old instances any more, so they drain (or stop when empty).
    const spaces = (await app.inject({ method: 'GET', url: '/api/admin/spaces', headers: { cookie: adminCookie } })).json() as { id: string }[];
    for (const sp of spaces) {
      expect((await app.inject({ method: 'PUT', url: `/api/admin/spaces/${sp.id}/kernel`, headers: { cookie: adminCookie }, payload: { kernelVersion: '1.0.1' } })).statusCode).toBe(200);
    }
    const statuses = new Map((await deps.runtime.pool.list(tenantA)).map((i) => [i.id, i.status]));
    expect(oldReady.map((id) => statuses.get(id)).every((st) => st === 'draining' || st === 'stopped')).toBe(true);
    // The session on the drained instance keeps working until it is closed.
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: a }, payload: { text: '[[say:仍可用]]' } })).statusCode).toBe(202);
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie: a } });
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
