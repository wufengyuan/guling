// Spec 005 AC4/AC5 against the compose PostgreSQL: a failed audit write rolls the business change back (503),
// except for the system-side safety actions, which take effect and raise an alert.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DomainError, RateLimiter, verifyAuditChain, type AuditSink, type RuntimeLauncher } from '@guling/core';
import { PgAuditReader, PgAuditSink, type Database } from '@guling/db';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { launchLocal } from '@guling/runtime-launcher';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `aud-${suffix}`, admin: 'root', password: 'root-password-A1' };
let app: FastifyInstance;
let deps: ServerDeps;
let db: Database;
let sim: SimModelServer;
let base: string;
let tenantId: string;
let spaceId: string;
let admin: string;
const logs: Record<string, unknown>[] = [];
/** Audit types that currently fail. */
const failing = new Set<string>();
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (l: string, password: string, tenantCode = A.code) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } });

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
  tenantId = (await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password })).tenantId;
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
    (e) => void logs.push(e),
    launcher,
    {
      audit: (database): AuditSink => {
        const real = new PgAuditSink(database);
        return {
          record: async (e) => {
            if (failing.has(e.type)) throw new DomainError('unavailable', '审计暂不可用，操作未生效，请稍后再试');
            await real.record(e);
          },
        };
      },
    },
  );
  deps = composed.deps;
  db = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent', hitl: true });
  await app.listen({ port, host: '127.0.0.1' });
  admin = cookieOf(await login(A.admin, A.password));
  spaceId = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: admin }, payload: { name: '审计' } })).json().id;
  await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: admin }, payload: { kernelVersion: '1.0.0' } });
});
afterAll(async () => {
  await app?.close();
  await deps?.runtime.pool.shutdown();
  await db?.close();
  await sim?.close();
});

async function newDoctor(login_: string): Promise<{ id: string; cookie: string }> {
  const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: admin }, payload: { login: login_, displayName: login_, password: 'doctor-password-1' } })).json();
  await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: admin }, payload: { roles: ['member'] } });
  return { id: m.id, cookie: cookieOf(await login(login_, 'doctor-password-1')) };
}

const withFailing = async <T>(type: string, fn: () => Promise<T>): Promise<T> => {
  failing.add(type);
  try {
    return await fn();
  } finally {
    failing.delete(type);
  }
};

describe('REQ-AUD-001 / spec 005 AC4 审计失败即拒绝', () => {
  it('creating a tenant: 503 and the tenant does not exist', async () => {
    const code = `aud-new-${suffix}`;
    const res = await withFailing('tenant.created', () => app.inject({ method: 'POST', url: '/api/admin/tenants', headers: { cookie: admin }, payload: { code, name: 'x' } }));
    expect(res.statusCode).toBe(503);
    expect(await db.withPlatform(async (tx) => (await tx.query('select 1 from tenants where code = $1', [code])).rows)).toEqual([]);
  });

  it('disabling a member: 503, the member stays active and keeps working', async () => {
    const d = await newDoctor('aud-dis');
    const res = await withFailing('member.disabled', () => app.inject({ method: 'PUT', url: `/api/admin/members/${d.id}/status`, headers: { cookie: admin }, payload: { status: 'disabled' } }));
    expect(res.statusCode).toBe(503);
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: d.cookie } })).statusCode).toBe(200); // web session not revoked
  });

  it('changing tenant roles and editing instructions: 503 and nothing changes', async () => {
    const d = await newDoctor('aud-roles');
    expect((await withFailing('member.tenant-roles', () => app.inject({ method: 'PUT', url: `/api/admin/members/${d.id}/roles`, headers: { cookie: admin }, payload: { tenantRoles: ['auditor'] } }))).statusCode).toBe(503);
    const roles = await db.withTenant(tenantId, async (tx) => (await tx.query<{ tenant_roles: string[] }>('select tenant_roles from members where id = $1', [d.id])).rows[0]!.tenant_roles);
    expect(roles).toEqual([]);
    await app.inject({ method: 'PUT', url: `/api/instructions/space/${spaceId}`, headers: { cookie: admin }, payload: { content: '原文' } });
    expect((await withFailing('instructions.updated', () => app.inject({ method: 'PUT', url: `/api/instructions/space/${spaceId}`, headers: { cookie: admin }, payload: { content: '改写' } }))).statusCode).toBe(503);
    expect((await app.inject({ method: 'GET', url: `/api/instructions/space/${spaceId}`, headers: { cookie: admin } })).json().content).toBe('原文');
  });

  it('creating a session fails cleanly; restarting an instance is refused and nothing drains', async () => {
    const d = await newDoctor('aud-ses');
    const res = await withFailing('session.created', () => app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: d.cookie }, payload: { spaceId, purpose: 'clinical' } }));
    expect(res.statusCode).toBe(503);
    const active = await db.withTenant(tenantId, async (tx) => (await tx.query("select 1 from sessions where member_id = $1 and status = 'active'", [d.id])).rows);
    expect(active).toEqual([]);
    const live = await db.withTenant(tenantId, async (tx) => (await tx.query("select 1 from kernel_credentials k join sessions s on s.id = k.session_id where s.member_id = $1 and k.revoked_at is null", [d.id])).rows);
    expect(live).toEqual([]);
    // A working session keeps an instance ready.
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: d.cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    const instance = (await deps.runtime.pool.list(tenantId)).find((i) => i.status === 'ready')!;
    expect((await withFailing('instance.restart-requested', () => app.inject({ method: 'POST', url: `/api/admin/instances/${instance.id}/restart`, headers: { cookie: admin } }))).statusCode).toBe(503);
    expect((await deps.runtime.pool.list(tenantId)).find((i) => i.id === instance.id)?.status).toBe('ready');
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie: d.cookie } });
  });

  it('ask_user: tool error and no to-do; deciding: 503 and the to-do stays pending', async () => {
    const d = await newDoctor('aud-apr');
    const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie: d.cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
    const events = async () => (await deps.sessions.events.after(tenantId, s.id, 0, 500)).map((e) => ({ type: e.type, ...e.payload }) as { type: string; output?: string });
    await withFailing('approval.requested', async () => {
      await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: d.cookie }, payload: { text: '[[call:mcp__guling__ask_user {"question":"审计失败时提问"}]]' } });
      await expect.poll(async () => (await events()).some((e) => e.type === 'turn.end'), { timeout: 8000 }).toBe(true);
    });
    expect((await events()).some((e) => e.type === 'tool.update' && String(e.output).includes('服务暂不可用'))).toBe(true);
    expect(await db.withTenant(tenantId, async (tx) => (await tx.query('select 1 from approvals where session_id = $1', [s.id])).rows)).toEqual([]);

    await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: d.cookie }, payload: { text: '[[call:mcp__guling__ask_user {"question":"第二次提问"}]]' } });
    await expect.poll(async () => (await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie: d.cookie } })).json().length, { timeout: 8000 }).toBe(1);
    const todo = (await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie: d.cookie } })).json()[0] as { id: string };
    expect((await withFailing('approval.decided', () => app.inject({ method: 'POST', url: `/api/approvals/${todo.id}/decision`, headers: { cookie: d.cookie }, payload: { action: 'reject' } }))).statusCode).toBe(503);
    expect((await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie: d.cookie } })).json()).toMatchObject([{ id: todo.id, status: 'pending' }]);

    // AC5: closing still takes effect when its audit fails, with an alert (and the pending to-do is cancelled).
    const res = await withFailing('session.closed', () => app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie: d.cookie } }));
    expect(res.statusCode).toBe(204);
    expect(await db.withTenant(tenantId, async (tx) => (await tx.query<{ status: string }>('select status from sessions where id = $1', [s.id])).rows[0]!.status)).toBe('closed');
    expect(logs.some((l) => l.level === 'alert' && l.event === 'audit.write-failed' && l.auditType === 'session.closed')).toBe(true);
    expect(await db.withTenant(tenantId, async (tx) => (await tx.query<{ status: string }>('select status from approvals where id = $1', [todo.id])).rows[0]!.status)).toBe('cancelled');
  });

  it("the tenant's audit chain is intact and holds the successful operations only", async () => {
    const rows = await new PgAuditReader(db).rows(tenantId);
    expect(verifyAuditChain(tenantId, rows)).toMatchObject({ ok: true });
    const types = new Set(rows.map((r) => r.type));
    expect(rows[0]!.type).toBe('tenant.bootstrapped'); // bootstrap is audited too (security review L6)
    for (const t of ['member.bootstrapped', 'space.created', 'member.created', 'space.member-roles', 'session.created', 'approval.requested', 'approval.cancelled']) expect(types).toContain(t);
    expect(types.has('member.disabled')).toBe(false);
    expect(types.has('session.closed')).toBe(true); // other sessions closed normally
    expect(rows.every((r) => !r.payload.includes('第二次提问') && !r.payload.includes('审计失败时提问') && !r.payload.includes('原文'))).toBe(true);
  });
});
