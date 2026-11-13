// Spec 004 end to end against the compose PostgreSQL: fake kernel → server-hosted guling tools → to-do → answer.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter, type RuntimeLauncher } from '@guling/core';
import type { Database } from '@guling/db';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { launchLocal } from '@guling/runtime-launcher';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `apr-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
const B = { code: `apr-b-${suffix}`, admin: 'root', password: 'root-password-B1' };
let app: FastifyInstance;
let deps: ServerDeps;
let db: Database;
let sim: SimModelServer;
let base: string;
let spaceId: string;
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (l: string, password: string, tenantCode = A.code) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } });

const textOf = async (res: Response) => JSON.stringify(await res.json());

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
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  await bootstrap(config, { tenantCode: B.code, tenantName: 'B', admin: B.admin, password: B.password });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-instances-'));
  const launcher: RuntimeLauncher = {
    launch: async (_host, plan) => launchLocal(plan, { rootDir, secrets: { K: 'k', GULING_MODEL_KEY: 'k' }, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'] }),
    remove: async () => undefined,
  };
  const composed = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, modelIds: ['sim-orchestrator'], workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), hitlUrl: base, adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    launcher,
  );
  deps = composed.deps;
  db = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent', hitl: true });
  await app.listen({ port, host: '127.0.0.1' });
  const admin = cookieOf(await login(A.admin, A.password));
  spaceId = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: admin }, payload: { name: '心内科' } })).json().id;
  await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: admin }, payload: { kernelVersion: '1.0.0' } });
  for (const doctor of ['dr-a', 'dr-b']) {
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: admin }, payload: { login: doctor, displayName: doctor, password: 'doctor-password-1' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: admin }, payload: { roles: ['member'] } });
  }
});
afterAll(async () => {
  await app?.close();
  await deps?.runtime.pool.shutdown();
  await db?.close();
  await sim?.close();
});

const eventsOf = async (tenantId: string, sessionId: string) => (await deps.sessions.events.after(tenantId, sessionId, 0, 500)).map((e) => ({ type: e.type, ...e.payload }));

describe('REQ-APR-001/002 待办闭环（真实数据库 + 假内核 + server 提供的 guling 工具）', () => {
  it('the model asks, the member answers, the session receives the answer and replies', async () => {
    const cookie = cookieOf(await login('dr-a', 'doctor-password-1'));
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie }, payload: { text: '[[call:mcp__guling__ask_user {"question":"请确认就诊科室","options":["心内科","神经内科"]}]]' } });
    await expect.poll(async () => (await eventsOf(me.tenantId, s.id)).map((e) => e.type), { timeout: 8000 }).toContain('turn.end');
    const toolResult = (await eventsOf(me.tenantId, s.id)).find((e) => e.type === 'tool.update' && String((e as { output?: string }).output ?? '').includes('问题已发送'));
    expect(toolResult).toBeDefined();
    const todos = (await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie } })).json() as { id: string; question: string; options: string[]; status: string }[];
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({ question: '请确认就诊科室', options: ['心内科', '神经内科'], status: 'pending', sensitiveHint: false });
    const decided = await app.inject({ method: 'POST', url: `/api/approvals/${todos[0]!.id}/decision`, headers: { cookie }, payload: { action: 'answer', text: '心内科' } });
    expect(decided.statusCode).toBe(200);
    expect(decided.json()).toMatchObject({ status: 'answered', answer: '心内科', sensitiveHint: false });
    await expect
      .poll(async () => (await eventsOf(me.tenantId, s.id)).some((e) => e.type === 'message.delta' && String((e as { text?: string }).text).includes('已回答：心内科')), { timeout: 8000 })
      .toBe(true);
    expect((await app.inject({ method: 'POST', url: `/api/approvals/${todos[0]!.id}/decision`, headers: { cookie }, payload: { action: 'reject' } })).statusCode).toBe(409);
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  });

  it('REQ-APR-001 approvals carry sensitiveHint (spec 006 AC9)', async () => {
    const cookie = cookieOf(await login('dr-a', 'doctor-password-1'));
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie }, payload: { text: '[[call:mcp__guling__ask_user {"question":"请提供患者的身份证号"}]]' } });
    await expect.poll(async () => (await eventsOf(me.tenantId, s.id)).some((e) => e.type === 'approval.requested'), { timeout: 8000 }).toBe(true);
    const todo = ((await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie } })).json() as { id: string; question: string; sensitiveHint: boolean }[]).find((t) => t.question === '请提供患者的身份证号')!;
    expect(todo.sensitiveHint).toBe(true);
    const decided = await app.inject({ method: 'POST', url: `/api/approvals/${todo.id}/decision`, headers: { cookie }, payload: { action: 'reject' } });
    expect(decided.json()).toMatchObject({ status: 'rejected', sensitiveHint: true });
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  });

  it("another member (404) and another tenant (404) cannot see or decide the to-do", async () => {
    const a = cookieOf(await login('dr-a', 'doctor-password-1'));
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: a } })).json();
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: a }, payload: { spaceId, purpose: 'clinical' } })).json();
    await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: a }, payload: { text: '[[call:mcp__guling__ask_user {"question":"跨成员测试"}]]' } });
    await expect.poll(async () => (await eventsOf(me.tenantId, s.id)).some((e) => e.type === 'approval.requested'), { timeout: 8000 }).toBe(true);
    const todo = ((await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie: a } })).json() as { id: string; question: string }[]).find((t) => t.question === '跨成员测试')!;
    const b = cookieOf(await login('dr-b', 'doctor-password-1'));
    const bAdmin = cookieOf(await login(B.admin, B.password, B.code));
    for (const cookie of [b, bAdmin]) {
      expect(((await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie } })).json() as { id: string }[]).some((t) => t.id === todo.id)).toBe(false);
      expect((await app.inject({ method: 'POST', url: `/api/approvals/${todo.id}/decision`, headers: { cookie }, payload: { action: 'reject' } })).statusCode).toBe(404);
    }
    // Closing the session cancels the to-do.
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie: a } });
    expect(((await app.inject({ method: 'GET', url: '/api/approvals?status=cancelled', headers: { cookie: a } })).json() as { id: string }[]).some((t) => t.id === todo.id)).toBe(true);
  });

  it('a member removed from the space can no longer raise to-dos with a still-valid credential', async () => {
    const admin = cookieOf(await login(A.admin, A.password));
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: admin }, payload: { login: 'dr-left', displayName: 'dr-left', password: 'doctor-password-1' } })).json();
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: admin }, payload: { roles: ['member'] } });
    const cookie = cookieOf(await login('dr-left', 'doctor-password-1'));
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    const instanceId = (await db.withTenant(me.tenantId, async (tx) => (await tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [s.id])).rows[0]!)).instance_id;
    const credential = await deps.credentials.issue({ tenantId: me.tenantId, memberId: m.id, spaceId, sessionId: s.id, instanceId, parentSessionId: null });
    // Space roles only carry tags: an empty role list removes the membership.
    await db.withTenant(me.tenantId, (tx) => tx.query('delete from space_members where space_id = $1 and member_id = $2', [spaceId, m.id]));
    const res = await fetch(`${base}/mcp/i/${instanceId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-guling-session': credential },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: { question: '离开空间后提问' } } }),
    });
    expect(await textOf(res)).toContain('身份校验失败');
    expect(await db.withTenant(me.tenantId, async (tx) => (await tx.query("select 1 from approvals where question = '离开空间后提问'")).rows)).toEqual([]);
  });

  it('without HITL_URL the server has no /mcp endpoint at all', async () => {
    const plain = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
    expect((await plain.inject({ method: 'POST', url: '/mcp/i/gsome-instance-1', payload: {} })).statusCode).toBe(404);
    await plain.close();
  });

  it('NFR-SEC-002 the tool endpoint refuses missing and forged credentials, a wrong instance and closed sessions, and creates nothing', async () => {
    const call = (instanceId: string, credential?: string) =>
      fetch(`${base}/mcp/i/${instanceId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(credential ? { 'x-guling-session': credential } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_user', arguments: { question: '伪造的问题' } } }),
      });
    const cookie = cookieOf(await login('dr-a', 'doctor-password-1'));
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).json();
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    const instanceId = (await db.withTenant(me.tenantId, async (tx) => (await tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [s.id])).rows[0]!)).instance_id;
    const forged = 'gls_' + 'A'.repeat(43);
    for (const res of [await call(instanceId), await call(instanceId, forged), await call('gother-instance-1', forged)]) {
      const body = JSON.stringify(await res.json());
      expect(body).toContain('isError');
      expect(body).toContain('身份校验失败');
    }
    // A genuine credential of this session: accepted on its own instance (positive control) …
    const genuine = await deps.credentials.issue({ tenantId: me.tenantId, memberId: me.member.id, spaceId, sessionId: s.id, instanceId, parentSessionId: null });
    expect(await textOf(await call(instanceId, genuine))).toContain('问题已发送');
    // … refused on another instance's path (instance binding), creating nothing.
    const other = await textOf(await call('gother-instance-1', genuine));
    expect(other).toContain('身份校验失败');
    // … and refused once the session is closed.
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
    expect(await textOf(await call(instanceId, genuine))).toContain('身份校验失败');
    const created = await db.withTenant(me.tenantId, async (tx) => (await tx.query("select 1 from approvals where session_id = $1 and question = '伪造的问题'", [s.id])).rows);
    expect(created).toHaveLength(1); // only the positive control
    expect((await fetch(`${base}/mcp/i/${instanceId}`)).status).toBe(405);
    // JSON-RPC batches are refused outright (one request must not fan out into many tool calls).
    const batch = await fetch(`${base}/mcp/i/${instanceId}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-guling-session': genuine }, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }]) });
    expect(batch.status).toBe(400);
    expect((await fetch(`${base}/mcp/i/..%2F..`, { method: 'POST' })).status).toBe(404);

  });
});
