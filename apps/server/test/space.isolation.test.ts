// Spec 015 AC1 (NFR-SEC-001): cross-space isolation within one tenant, against the compose PostgreSQL with the
// fake kernel and the server-hosted guling tools (to-dos). Two spaces X and Y; members ox, oy, mx, my, mxy.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter, type RuntimeLauncher } from '@guling/core';
import type { Database } from '@guling/db';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { busPorts, busRuntime, startBus, testKeys } from './tool-bus-stack.ts';
import { localTestLauncher } from './local-launcher.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';

const suffix = randomUUID().slice(0, 8);
const T = { code: `spc-${suffix}`, admin: 'root', password: 'root-password-S1' };
const PASSWORD = 'member-password-1';
let app: FastifyInstance;
let bus: Awaited<ReturnType<typeof startBus>> | undefined;
let deps: ServerDeps;
let db: Database;
let sim: SimModelServer;
let tenantId: string;
let admin: string;
let X: string;
let Y: string;
const ids: Record<'ox' | 'oy' | 'mx' | 'my' | 'mxy', string> = { ox: '', oy: '', mx: '', my: '', mxy: '' };

type Res = { statusCode: number; body: string; json(): any };
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = async (l: string) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: T.code, login: l, password: l === T.admin ? T.password : PASSWORD } }));
const req = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, cookie: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Res> =>
  app.inject({ method, url, headers: { cookie, ...headers }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) }) as unknown as Promise<Res>;

/**
 * Opens the event stream over real HTTP (an allowed stream never ends, so `inject` would hang): returns the
 * status, and the body only for refusals; an opened stream is aborted at once.
 */
async function events(sessionId: string, cookie: string, query = '', headers: Record<string, string> = {}): Promise<Res> {
  await app.listen({ port: 0, host: '127.0.0.1' }).catch(() => undefined);
  const { port } = app.server.address() as { port: number };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions/${sessionId}/events${query}`, { headers: { cookie, ...headers }, signal: ctrl.signal });
    const body = res.status === 200 ? '(stream opened)' : await res.text();
    return { statusCode: res.status, body, json: () => JSON.parse(body) };
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

type Session = { id: string; spaceId: string; status: string };
type Todo = { id: string; sessionId: string; spaceId: string; question: string; status: string };
const APPROVAL_STATUSES = ['pending', 'answered', 'approved', 'rejected', 'expired', 'cancelled'] as const;
const eventTypes = async (sessionId: string): Promise<string[]> => (await deps.sessions.events.after(tenantId, sessionId, 0, 500)).map((e) => e.type);

/** Opens a session in `spaceId` and has the model raise one to-do in it; returns both. */
async function sessionWithTodo(cookie: string, spaceId: string, question: string): Promise<{ session: Session; todo: Todo }> {
  const created = await req('POST', '/api/sessions', cookie, { spaceId, purpose: 'clinical' });
  expect(created.statusCode, created.body).toBe(201);
  const session = created.json() as Session;
  expect((await req('POST', `/api/sessions/${session.id}/messages`, cookie, { text: `[[call:mcp__guling__ask_user {"question":"${question}"}]]` })).statusCode).toBe(202);
  await expect.poll(async () => eventTypes(session.id), { timeout: 8000 }).toContain('approval.requested');
  await expect.poll(async () => eventTypes(session.id), { timeout: 8000 }).toContain('turn.end');
  const todo = ((await req('GET', '/api/approvals', cookie)).json() as Todo[]).find((t) => t.question === question)!;
  expect(todo).toBeDefined();
  return { session, todo };
}

/** Every listed session and to-do of `cookie`, across all to-do statuses. */
async function listsOf(cookie: string): Promise<{ sessions: Session[]; todos: Todo[] }> {
  const sessions = (await req('GET', '/api/sessions', cookie)).json() as Session[];
  const todos: Todo[] = [];
  for (const status of APPROVAL_STATUSES) todos.push(...((await req('GET', `/api/approvals?status=${status}`, cookie)).json() as Todo[]));
  return { sessions, todos };
}

/** Every way into one session: view, event stream (plain, `after`, `Last-Event-ID`), send, cancel, close. */
const sessionProbes = (sessionId: string): [string, (cookie: string) => Promise<Res>][] => [
  ['view', (c) => req('GET', `/api/sessions/${sessionId}`, c)],
  ['events', (c) => events(sessionId, c)],
  ['events?after', (c) => events(sessionId, c, '?after=1')],
  ['events Last-Event-ID', (c) => events(sessionId, c, '', { 'last-event-id': '1' })],
  ['send', (c) => req('POST', `/api/sessions/${sessionId}/messages`, c, { text: '越权消息' })],
  ['cancel', (c) => req('POST', `/api/sessions/${sessionId}/cancel`, c)],
  ['close', (c) => req('DELETE', `/api/sessions/${sessionId}`, c)],
];
const decisionProbes = (todoId: string): [string, (cookie: string) => Promise<Res>][] => [
  ['answer', (c) => req('POST', `/api/approvals/${todoId}/decision`, c, { action: 'answer', text: '越权答复' })],
  ['reject', (c) => req('POST', `/api/approvals/${todoId}/decision`, c, { action: 'reject' })],
];

beforeAll(async () => {
  sim = await startSimModel();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: T.code, tenantName: '空间隔离', admin: T.admin, password: T.password });
  const keys = testKeys();
  const ports = await busPorts();
  const launcher: RuntimeLauncher = localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-fake-instances-')));
  const composed = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local', '1.0.1': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), ...busRuntime(keys, ports), adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    launcher,
  );
  deps = composed.deps;
  db = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  bus = await startBus(deps, keys, ports);
  admin = await login(T.admin);
  tenantId = (await req('GET', '/api/me', admin)).json().tenantId;
  X = (await req('POST', '/api/admin/spaces', admin, { name: '空间X' })).json().id;
  Y = (await req('POST', '/api/admin/spaces', admin, { name: '空间Y' })).json().id;
  for (const space of [X, Y]) expect((await req('PUT', `/api/admin/spaces/${space}/kernel`, admin, { kernelVersion: '1.0.0' })).statusCode).toBe(200);
  const memberships: [keyof typeof ids, [string, string[]][]][] = [
    ['ox', [[X, ['space_owner', 'member']]]],
    ['oy', [[Y, ['space_owner', 'member']]]],
    ['mx', [[X, ['member']]]],
    ['my', [[Y, ['member']]]],
    ['mxy', [[X, ['member']], [Y, ['member']]]],
  ];
  for (const [name, spaces] of memberships) {
    const m = await req('POST', '/api/admin/members', admin, { login: name, displayName: `${name} 医生`, password: PASSWORD });
    expect(m.statusCode, m.body).toBe(201);
    ids[name] = m.json().id;
    for (const [space, roles] of spaces) expect((await req('PUT', `/api/admin/spaces/${space}/members/${ids[name]}`, admin, { roles })).statusCode).toBe(200);
  }
});
afterAll(async () => {
  await bus?.close();
  await app?.close();
  await deps?.runtime.pool.shutdown();
  await db?.close();
  await sim?.close();
});

describe('NFR-SEC-001 跨空间：空间负责人（规格 015 AC1）', () => {
  it("NFR-SEC-001 oy (space_owner of Y) gets 403 on every read and write of X's config, members, kernel and status; X is unchanged", async () => {
    const oy = await login('oy');
    const xConfig = (await req('GET', `/api/admin/spaces/${X}/config`, admin)).json();
    const xMembers = (await req('GET', `/api/admin/spaces/${X}/members`, admin)).json();
    const cfg = { ...xConfig.config, presets: ['intruder'] };
    const probes: [string, Promise<Res>][] = [
      ['GET config', req('GET', `/api/admin/spaces/${X}/config`, oy)],
      ['PUT config', req('PUT', `/api/admin/spaces/${X}/config`, oy, { revision: xConfig.revision, config: cfg })],
      ['GET members', req('GET', `/api/admin/spaces/${X}/members`, oy)],
      ['PUT members (self)', req('PUT', `/api/admin/spaces/${X}/members/${ids.oy}`, oy, { roles: ['space_owner'] })],
      ['PUT members (other)', req('PUT', `/api/admin/spaces/${X}/members/${ids.mx}`, oy, { roles: ['member', 'doctor'] })],
      ['PUT kernel', req('PUT', `/api/admin/spaces/${X}/kernel`, oy, { kernelVersion: '1.0.1' })],
      ['PUT status', req('PUT', `/api/admin/spaces/${X}/status`, oy, { status: 'disabled' })],
    ];
    for (const [name, probe] of probes) {
      const res = await probe;
      expect(res.statusCode, `${name}: ${res.body}`).toBe(403);
      expect(res.json().code).toBe('forbidden');
    }
    // Control: on their own space oy reads config and members (status and kernel stay tenant-admin only).
    expect((await req('GET', `/api/admin/spaces/${Y}/config`, oy)).statusCode).toBe(200);
    expect((await req('GET', `/api/admin/spaces/${Y}/members`, oy)).statusCode).toBe(200);
    expect((await req('PUT', `/api/admin/spaces/${Y}/kernel`, oy, { kernelVersion: '1.0.0' })).statusCode).toBe(403);
    expect((await req('PUT', `/api/admin/spaces/${Y}/status`, oy, { status: 'active' })).statusCode).toBe(403);
    // X is exactly as before: configuration, revision, members, status and kernel.
    expect((await req('GET', `/api/admin/spaces/${X}/config`, admin)).json()).toEqual(xConfig);
    expect((await req('GET', `/api/admin/spaces/${X}/members`, admin)).json()).toEqual(xMembers);
    expect(((await req('GET', '/api/admin/spaces', admin)).json() as { id: string }[]).find((s) => s.id === X)).toMatchObject({ status: 'active', kernelVersion: '1.0.0' });
    expect((await req('GET', '/api/me', oy)).json().spaces.map((s: { id: string }) => s.id)).toEqual([Y]);
  });

  it("NFR-SEC-001 oy's session and to-do lists contain nothing from X, and X's sessions and to-dos are 404 to oy", async () => {
    const oy = await login('oy');
    const ox = await login('ox');
    const mx = await login('mx');
    const ownX = await sessionWithTodo(ox, X, 'X负责人的问题');
    const memberX = await sessionWithTodo(mx, X, 'X成员的问题');
    const ownY = await sessionWithTodo(oy, Y, 'Y负责人的问题');
    const lists = await listsOf(oy);
    // Control: oy's own Y session and to-do are listed.
    expect(lists.sessions.map((s) => s.id)).toContain(ownY.session.id);
    expect(lists.todos.map((t) => t.id)).toContain(ownY.todo.id);
    expect(lists.sessions.filter((s) => s.spaceId === X)).toEqual([]);
    expect(lists.todos.filter((t) => t.spaceId === X || [ownX.session.id, memberX.session.id].includes(t.sessionId))).toEqual([]);
    for (const { session, todo } of [ownX, memberX]) {
      for (const [name, probe] of [...sessionProbes(session.id), ...decisionProbes(todo.id)]) {
        const res = await probe(oy);
        expect(res.statusCode, `${name}: ${res.body}`).toBe(404);
      }
    }
    // Nothing happened to X's sessions and to-dos.
    for (const [cookie, { session, todo }] of [[ox, ownX], [mx, memberX]] as const) {
      expect((await req('GET', `/api/sessions/${session.id}`, cookie)).json().status).toBe('active');
      expect(((await req('GET', '/api/approvals', cookie)).json() as Todo[]).find((t) => t.id === todo.id)?.status).toBe('pending');
      expect(await eventTypes(session.id)).not.toContain('session.closed');
    }
  });
});

describe('NFR-SEC-001 跨空间：普通成员（规格 015 AC1）', () => {
  it("NFR-SEC-001 my (member of Y) gets 404 on mx's session in X: view, events (incl. after and Last-Event-ID), send, cancel, close, and its to-dos", async () => {
    const mx = await login('mx');
    const my = await login('my');
    const { session, todo } = await sessionWithTodo(mx, X, 'mx的待办');
    const eventsBefore = (await eventTypes(session.id)).length;
    for (const [name, probe] of [...sessionProbes(session.id), ...decisionProbes(todo.id)]) {
      const res = await probe(my);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(404);
    }
    const lists = await listsOf(my);
    expect(lists.sessions.filter((s) => s.spaceId === X || s.id === session.id)).toEqual([]);
    expect(lists.todos.filter((t) => t.spaceId === X || t.id === todo.id)).toEqual([]);
    // mx's session and to-do are untouched: still active, still pending, no message from my.
    expect((await req('GET', `/api/sessions/${session.id}`, mx)).json().status).toBe('active');
    expect(((await req('GET', '/api/approvals', mx)).json() as Todo[]).find((t) => t.id === todo.id)?.status).toBe('pending');
    const stored = await deps.sessions.events.after(tenantId, session.id, 0, 500);
    expect(stored).toHaveLength(eventsBefore);
    expect(JSON.stringify(stored.map((e) => e.payload))).not.toContain('越权');
    // Control: mx still decides the to-do.
    expect((await req('POST', `/api/approvals/${todo.id}/decision`, mx, { action: 'reject' })).statusCode).toBe(200);
  });
});

describe('NFR-SEC-001 跨空间：同属两个空间的成员（规格 015 AC1）', () => {
  let mxy: string;
  let inX: { session: Session; todo: Todo };
  let inY: { session: Session; todo: Todo };

  it('NFR-SEC-001 mxy: every listed session and to-do carries the space it was created in', async () => {
    mxy = await login('mxy');
    expect((await req('GET', '/api/me', mxy)).json().spaces.map((s: { id: string }) => s.id).toSorted()).toEqual([X, Y].toSorted());
    inX = await sessionWithTodo(mxy, X, 'mxy在X的待办');
    inY = await sessionWithTodo(mxy, Y, 'mxy在Y的待办');
    const extraY = (await req('POST', '/api/sessions', mxy, { spaceId: Y, purpose: 'clinical' })).json() as Session;
    const expected = new Map([[inX.session.id, X], [inY.session.id, Y], [extraY.id, Y]]);
    const { sessions, todos } = await listsOf(mxy);
    expect(sessions.map((s) => s.id).toSorted()).toEqual([...expected.keys()].toSorted());
    for (const s of sessions) expect(s.spaceId, s.id).toBe(expected.get(s.id));
    // The detail view agrees with the list.
    for (const [id, space] of expected) expect((await req('GET', `/api/sessions/${id}`, mxy)).json().spaceId).toBe(space);
    expect(todos.map((t) => [t.id, t.spaceId, t.sessionId]).toSorted()).toEqual(
      [
        [inX.todo.id, X, inX.session.id],
        [inY.todo.id, Y, inY.session.id],
      ].toSorted(),
    );
    await req('DELETE', `/api/sessions/${extraY.id}`, mxy);
  });

  it("NFR-SEC-001 mxy removed from Y: Y's sessions and to-dos leave the lists, X's stay and keep working", async () => {
    // There is no API to drop a membership (space roles are non-empty tags): remove the row, as an operator would.
    await db.withTenant(tenantId, (tx) => tx.query('delete from space_members where space_id = $1 and member_id = $2', [Y, ids.mxy]));
    expect((await req('GET', '/api/me', mxy)).json().spaces.map((s: { id: string }) => s.id)).toEqual([X]);
    const { sessions, todos } = await listsOf(mxy);
    expect(sessions.map((s) => s.id)).toEqual([inX.session.id]);
    expect(sessions.every((s) => s.spaceId === X)).toBe(true);
    expect(todos.map((t) => t.id)).toEqual([inX.todo.id]);
    // A new session in Y is refused; X works: view, events, send, and deciding its to-do.
    expect((await req('POST', '/api/sessions', mxy, { spaceId: Y, purpose: 'clinical' })).statusCode).toBe(403);
    expect((await req('GET', `/api/sessions/${inX.session.id}`, mxy)).json()).toMatchObject({ spaceId: X, status: 'active' });
    expect((await events(inX.session.id, mxy, '', { 'last-event-id': '1' })).statusCode).toBe(200);
    expect((await req('POST', `/api/sessions/${inX.session.id}/messages`, mxy, { text: '[[say:X仍可用]]' })).statusCode).toBe(202);
    const decided = await req('POST', `/api/approvals/${inX.todo.id}/decision`, mxy, { action: 'answer', text: '好' });
    expect(decided.statusCode, decided.body).toBe(200);
    expect(decided.json()).toMatchObject({ status: 'answered', spaceId: X });
    // Y's to-do was not decided by anything above.
    const stored = await db.withTenant(tenantId, async (tx) => (await tx.query<{ status: string }>('select status from approvals where id = $1', [inY.todo.id])).rows[0]);
    expect(stored?.status).toBe('pending');
  });

  it("NFR-SEC-001 mxy removed from Y: direct access to Y's session (view, events, send, cancel) and to-do (decide) is refused with 403", async () => {
    const results: string[] = [];
    for (const [name, probe] of [...sessionProbes(inY.session.id).filter(([n]) => n !== 'close'), ...decisionProbes(inY.todo.id)]) {
      const res = await probe(mxy);
      results.push(`${name} → ${res.statusCode}`);
    }
    // Spec 015 AC1 (revised): refused with 403 — the existing contract (the member's own sessions: existence is known to
    // them). One assertion over all probes, so a report names every deviating route at once.
    expect(results).toEqual([...sessionProbes('').filter(([n]) => n !== 'close'), ...decisionProbes('')].map(([name]) => `${name} → 403`));
    const stored = await db.withTenant(tenantId, async (tx) => (await tx.query<{ status: string }>('select status from approvals where id = $1', [inY.todo.id])).rows[0]);
    expect(stored?.status).toBe('pending');
  });
});
