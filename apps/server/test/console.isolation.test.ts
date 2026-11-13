// Spec 007 against the compose PostgreSQL: space configuration, model catalogue, kernels, audit query.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DomainError, RateLimiter, type AuditSink, type RuntimeLauncher } from '@guling/core';
import { Database, PgAuditSink } from '@guling/db';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { launchLocal } from '@guling/runtime-launcher';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `con-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
const B = { code: `con-b-${suffix}`, admin: 'root', password: 'root-password-B1' };
let app: FastifyInstance;
let deps: ServerDeps;
let db: Database;
let sim: SimModelServer;
let admin: string;
let spaceA: string;
let spaceB: string;
const failing = new Set<string>();
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (l: string, password: string, tenantCode = A.code) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } });
type Res = { statusCode: number; json(): any };
const req = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, cookie: string, payload?: unknown): Promise<Res> =>
  app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) }) as unknown as Promise<Res>;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as { port: number };
  await new Promise((r) => s.close(r));
  return port;
}

async function member(loginName: string, tenantRoles: string[] = []): Promise<{ id: string; cookie: string }> {
  const m = (await req('POST', '/api/admin/members', admin, { login: loginName, displayName: `${loginName} 医生`, password: 'member-password-1', tenantRoles })).json();
  return { id: m.id, cookie: cookieOf(await login(loginName, 'member-password-1')) };
}

beforeAll(async () => {
  sim = await startSimModel();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  await bootstrap(config, { tenantCode: B.code, tenantName: 'B', admin: B.admin, password: B.password });
  const port = await freePort();
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-instances-'));
  const launcher: RuntimeLauncher = {
    launch: async (_host, plan) => launchLocal(plan, { rootDir, secrets: { K: 'k', GULING_MODEL_KEY: 'k' }, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'] }),
    remove: async () => undefined,
  };
  const composed = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local', '1.0.1': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, modelIds: ['sim-orchestrator'], workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), hitlUrl: `http://127.0.0.1:${port}`, adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    launcher,
    {
      audit: (database): AuditSink => {
        const real = new PgAuditSink(database);
        return { record: async (e) => (failing.has(e.type) ? Promise.reject(new DomainError('unavailable', '审计暂不可用，操作未生效，请稍后再试')) : real.record(e)) };
      },
    },
  );
  deps = composed.deps;
  db = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent', hitl: true });
  await app.listen({ port, host: '127.0.0.1' });
  admin = cookieOf(await login(A.admin, A.password));
  spaceA = (await req('POST', '/api/admin/spaces', admin, { name: '心内科' })).json().id;
  const adminB = cookieOf(await login(B.admin, B.password, B.code));
  spaceB = (await req('POST', '/api/admin/spaces', adminB, { name: '外院空间' })).json().id;
});
afterAll(async () => {
  await app?.close();
  await deps?.runtime.pool.shutdown();
  await db?.close();
  await sim?.close();
});

const cfg = (over: Record<string, unknown> = {}) => ({ presets: [], modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical', ...over });

describe('REQ-TEN-004 AC4 空间配置（真实数据库）', () => {
  it('versioned saves keep the kernel version; stale revisions 409; other tenants 404; owners only their space; auditors read only', async () => {
    const before = (await req('GET', `/api/admin/spaces/${spaceA}/config`, admin)).json();
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/kernel`, admin, { kernelVersion: '1.0.1' })).statusCode).toBe(200);
    const v0 = (await req('GET', `/api/admin/spaces/${spaceA}/config`, admin)).json();
    // Switching the kernel is a configuration change too: an editor holding the old revision must refresh.
    expect(v0.revision).toBe(before.revision + 1);
    expect(v0).toMatchObject({ kernelVersion: '1.0.1', config: cfg() });
    const saved = await req('PUT', `/api/admin/spaces/${spaceA}/config`, admin, { revision: v0.revision, config: cfg({ presets: ['soap'] }) });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ revision: v0.revision + 1, kernelVersion: '1.0.1' });
    expect((await req('GET', `/api/admin/spaces/${spaceA}/config`, admin)).json()).toMatchObject({ kernelVersion: '1.0.1', config: { presets: ['soap'] } });
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, admin, { revision: v0.revision, config: cfg() })).statusCode).toBe(409);
    // Reserved key and unknown keys are refused by the schema.
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, admin, { revision: v0.revision + 1, config: { ...cfg(), kernelVersion: '1.0.0' } })).statusCode).toBe(400);
    // Another tenant's space is not found (RLS), never a conflict.
    expect((await req('PUT', `/api/admin/spaces/${spaceB}/config`, admin, { revision: 0, config: cfg() })).statusCode).toBe(404);
    // A space owner edits only their own space; an auditor reads but cannot write.
    const own = await member('owner1');
    await req('PUT', `/api/admin/spaces/${spaceA}/members/${own.id}`, admin, { roles: ['space_owner'] });
    const other = (await req('POST', '/api/admin/spaces', admin, { name: '神经内科' })).json().id as string;
    const ownCookie = cookieOf(await login('owner1', 'member-password-1'));
    expect((await req('PUT', `/api/admin/spaces/${other}/config`, ownCookie, { revision: 0, config: cfg() })).statusCode).toBe(403);
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, ownCookie, { revision: v0.revision + 1, config: cfg() })).statusCode).toBe(200);
    const aud = await member('auditor1', ['auditor']);
    expect((await req('GET', `/api/admin/spaces/${spaceA}/config`, aud.cookie)).statusCode).toBe(200);
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, aud.cookie, { revision: v0.revision + 2, config: cfg() })).statusCode).toBe(403);
    // Space members are listed with names for owners.
    const members = (await req('GET', `/api/admin/spaces/${spaceA}/members`, ownCookie)).json() as { login: string; displayName: string }[];
    expect(members.find((m) => m.login === 'owner1')).toMatchObject({ displayName: 'owner1 医生' });
  });

  it('an audit failure leaves the configuration unchanged (503)', async () => {
    const v = (await req('GET', `/api/admin/spaces/${spaceA}/config`, admin)).json();
    failing.add('space.config');
    try {
      expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, admin, { revision: v.revision, config: cfg({ presets: ['lost'] }) })).statusCode).toBe(503);
    } finally {
      failing.delete('space.config');
    }
    expect((await req('GET', `/api/admin/spaces/${spaceA}/config`, admin)).json()).toMatchObject({ revision: v.revision, config: v.config });
  });
});

describe('REQ-MOD-002 AC5 模型目录（真实数据库）', () => {
  it('stores KMS paths only, keeps egress consistent with the backend, and refuses deleting referenced models', async () => {
    const put = (name: string, body: Record<string, unknown>) => req('PUT', `/api/admin/models/${name}`, admin, body);
    const tenantA = (await req('GET', '/api/me', admin)).json().tenantId as string;
    const tenantB = (await req('GET', '/api/me', cookieOf(await login(B.admin, B.password, B.code)))).json().tenantId as string;
    const ref = `openbao:kv/guling/${tenantA}/models/deepseek`;
    expect((await put('ds-chat', { backend: 'deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: ref })).statusCode).toBe(200);
    for (const bad of ['sk-proj-abcdef', 'openbao:kv/models/deepseek', `openbao:kv/guling/${tenantB}/models/deepseek`, `openbao:kv/guling/${tenantA}/models/SK-proj`, `openbao:kv/guling/${tenantA}/models/${'a'.repeat(65)}`]) {
      expect((await put('bad', { backend: 'deepseek', backendModel: 'm', egress: true, keyRef: bad })).statusCode, bad).toBe(400);
    }
    // An explicit null key reference stays null (request coercion must not turn it into "").
    const local = await put('local-null-key', { backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, keyRef: null });
    expect(local.statusCode).toBe(200);
    expect(local.json().keyRef).toBeNull();
    // sim / ollama can never be marked egress; deepseek always is (semantic 400; database constraints behind it).
    expect((await put('sim1', { backend: 'sim', backendModel: 'sim', egress: true })).statusCode).toBe(400);
    expect((await put('ds2', { backend: 'deepseek', backendModel: 'm', egress: false })).statusCode).toBe(400);
    // Second line: the database itself refuses an untied or foreign key reference, and a mismatched egress flag.
    const ownerDb = new Database(localDbConfig());
    try {
      const insert = (keyRef: string | null, backend = 'deepseek', egress = true) =>
        ownerDb.withOwner((tx) =>
          tx.query("insert into model_catalog (tenant_id, name, backend, backend_model, egress, key_ref, updated_by) select $1, 'db-direct', $2, 'm', $3, $4, id from members where tenant_id = $1 limit 1", [tenantA, backend, egress, keyRef]),
        );
      for (const bad of ['openbao:kv/models/deepseek', `openbao:kv/guling/${tenantB}/models/deepseek`, `openbao:kv/guling/${tenantA}/models/a/b`]) {
        await expect(insert(bad), bad).rejects.toThrow(/key_ref_is_tenant_path/);
      }
      await expect(insert(null, 'sim', true)).rejects.toThrow(/check/);
      await expect(insert(null, 'deepseek', false)).rejects.toThrow(/check/);
    } finally {
      await ownerDb.close();
    }
    // Space owners see the catalogue but not where keys live.
    const keyOwner = await member('keyowner');
    await req('PUT', `/api/admin/spaces/${spaceA}/members/${keyOwner.id}`, admin, { roles: ['space_owner'] });
    const ownerView = (await req('GET', '/api/admin/models', cookieOf(await login('keyowner', 'member-password-1')))).json() as { name: string; keyRef: string | null }[];
    expect(ownerView.find((m) => m.name === 'ds-chat')!.keyRef).toBeNull();
    const v = (await req('GET', `/api/admin/spaces/${spaceA}/config`, admin)).json();
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, admin, { revision: v.revision, config: cfg({ modelRoute: { orchestrator: 'missing' } }) })).statusCode).toBe(400);
    // A space owner may not newly route their space to an egress model (M3); the tenant admin may.
    const ownerCookie = cookieOf(await login('keyowner', 'member-password-1'));
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, ownerCookie, { revision: v.revision, config: cfg({ modelRoute: { orchestrator: 'ds-chat' } }) })).statusCode).toBe(403);
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, admin, { revision: v.revision, config: cfg({ toolAllowlist: { doctor: ['mcp__guling__lab_query', 'bash'] } }) })).statusCode).toBe(400);
    expect((await req('PUT', `/api/admin/spaces/${spaceA}/config`, admin, { revision: v.revision, config: cfg({ modelRoute: { orchestrator: 'ds-chat' } }) })).statusCode).toBe(200);
    expect((await req('DELETE', '/api/admin/models/ds-chat', admin)).statusCode).toBe(409);
    expect((await req('GET', '/api/admin/models', admin)).json().map((m: { name: string }) => m.name)).toContain('ds-chat');
  });

  it('deleting a model and routing a space to it at the same time never leaves a dangling route', async () => {
    await req('PUT', '/api/admin/models/race-model', admin, { backend: 'ollama', backendModel: 'qwen', egress: false });
    const space = (await req('POST', '/api/admin/spaces', admin, { name: `并发-${suffix}` })).json().id as string;
    const v = (await req('GET', `/api/admin/spaces/${space}/config`, admin)).json();
    const [del, save] = await Promise.all([req('DELETE', '/api/admin/models/race-model', admin), req('PUT', `/api/admin/spaces/${space}/config`, admin, { revision: v.revision, config: cfg({ modelRoute: { executor: 'race-model' } }) })]);
    const modelExists = (await req('GET', '/api/admin/models', admin)).json().some((m: { name: string }) => m.name === 'race-model');
    const routed = (await req('GET', `/api/admin/spaces/${space}/config`, admin)).json().config.modelRoute.executor === 'race-model';
    // Either the delete won (save 400, nothing routed) or the save won (delete 409, model kept).
    expect([del.statusCode, save.statusCode].toSorted()).toSatisfy((codes: number[]) => JSON.stringify(codes) === '[200,409]' || JSON.stringify(codes) === '[204,400]');
    expect(!routed || modelExists).toBe(true);
  });
});

describe('REQ-TEN-002 职责分离（安全审查 H1）', () => {
  it('a tenant admin cannot change their own tenant roles, and nobody holds tenant_admin and auditor together', async () => {
    const self = await member('selfgrant', ['tenant_admin']);
    expect((await req('PUT', `/api/admin/members/${self.id}/roles`, self.cookie, { tenantRoles: ['tenant_admin', 'auditor'] })).statusCode).toBe(400);
    expect((await req('PUT', `/api/admin/members/${self.id}/roles`, self.cookie, { tenantRoles: ['auditor'] })).statusCode).toBe(403);
    // The same UUID in upper case is still oneself (PostgreSQL compares uuids case-insensitively).
    expect((await req('PUT', `/api/admin/members/${self.id.toUpperCase()}/roles`, self.cookie, { tenantRoles: ['auditor'] })).statusCode).toBe(403);
    expect((await req('PUT', `/api/admin/members/${self.id.toUpperCase()}/status`, self.cookie, { status: 'disabled' })).statusCode).toBe(400);
    expect((await req('GET', '/api/admin/audit', self.cookie)).statusCode).toBe(403);
    expect((await req('POST', '/api/admin/members', admin, { login: 'both1', displayName: 'x', password: 'member-password-1', tenantRoles: ['tenant_admin', 'auditor'] })).statusCode).toBe(400);
    const other = await member('sod-target', ['auditor']);
    expect((await req('PUT', `/api/admin/members/${other.id}/roles`, self.cookie, { tenantRoles: ['auditor', 'tenant_admin'] })).statusCode).toBe(400);
  });
});

describe('REQ-SES-008 AC6 可用内核版本', () => {
  it('lists configured, supported versions to tenant admins only', async () => {
    const res = (await req('GET', '/api/admin/kernels', admin)).json();
    expect(res.versions).toEqual(expect.arrayContaining(['1.0.0', '1.0.1']));
    const m = await member('plain1');
    expect((await req('GET', '/api/admin/kernels', m.cookie)).statusCode).toBe(403);
  });
});

describe('REQ-AUD-002 AC7 审计查询（真实数据库）', () => {
  it('auditors search by type, actor and session (incl. decided and expired to-dos); tenant admins cannot; verification reports the chain', async () => {
    // A plain tenant admin (not the bootstrap platform admin) has no audit read: separation of duties.
    const plainAdmin = await member('admin2', ['tenant_admin']);
    expect((await req('GET', '/api/admin/audit', plainAdmin.cookie)).statusCode).toBe(403);
    const aud = cookieOf(await login('auditor1', 'member-password-1'));
    const doctor = await member('doctor1');
    await req('PUT', `/api/admin/spaces/${spaceA}/members/${doctor.id}`, admin, { roles: ['member'] });
    const docCookie = cookieOf(await login('doctor1', 'member-password-1'));
    const s = (await req('POST', '/api/sessions', docCookie, { spaceId: spaceA, purpose: 'clinical' })).json();
    expect(s.id).toBeTruthy();
    await req('POST', `/api/sessions/${s.id}/messages`, docCookie, { text: '[[call:mcp__guling__ask_user {"question":"第一问"}]] [[call:mcp__guling__ask_user {"question":"第二问"}]]' });
    let todos: { id: string; question: string }[] = [];
    for (let i = 0; i < 40 && todos.length < 2; i++) {
      todos = (await req('GET', '/api/approvals', docCookie)).json();
      if (todos.length < 2) await new Promise((r) => setTimeout(r, 200));
    }
    expect(todos).toHaveLength(2);
    await req('POST', `/api/approvals/${todos[0]!.id}/decision`, docCookie, { action: 'answer', text: '好' });
    // Expire the other one through the sweeper.
    const tenantId = (await req('GET', '/api/me', admin)).json().tenantId as string;
    const ownerDb = new Database(localDbConfig()); // the app pool has no owner connection
    await ownerDb.withOwner((tx) => tx.query("update approvals set expires_at = now() - interval '1 second' where id = $1", [todos[1]!.id]));
    await ownerDb.close();
    await deps.approvals.sweep(1000);
    const bySession = (await req('GET', `/api/admin/audit?sessionId=${s.id}`, aud)).json() as { type: string; at: string; seq: number }[];
    expect(bySession.map((e) => e.type)).toEqual(expect.arrayContaining(['session.created', 'approval.requested', 'approval.decided', 'approval.expired']));
    const byType = (await req('GET', '/api/admin/audit?type=space.&limit=100', aud)).json() as { type: string; seq: number }[];
    expect(byType.length).toBeGreaterThan(0);
    expect(byType.every((e) => e.type.startsWith('space.'))).toBe(true);
    expect(byType.map((e) => e.seq)).toEqual(byType.map((e) => e.seq).toSorted((a, b) => b - a));
    const byActor = (await req('GET', `/api/admin/audit?actor=system`, aud)).json() as { actor: string }[];
    expect(byActor.every((e) => e.actor === 'system')).toBe(true);
    const byDoctor = (await req('GET', `/api/admin/audit?actor=${doctor.id}`, aud)).json() as { actor: string; type: string }[];
    expect(byDoctor.length).toBeGreaterThan(0);
    expect(byDoctor.every((e) => e.actor === doctor.id)).toBe(true);
    expect(byDoctor.map((e) => e.type)).toContain('session.created');
    // Time window: from is inclusive, to exclusive.
    const created = bySession.find((e) => e.type === 'session.created') as unknown as { at: string; seq: number };
    const at = encodeURIComponent(created.at);
    const fromAt = (await req('GET', `/api/admin/audit?sessionId=${s.id}&from=${at}`, aud)).json() as { seq: number }[];
    expect(fromAt.map((e) => e.seq)).toContain(created.seq);
    const toAt = (await req('GET', `/api/admin/audit?sessionId=${s.id}&to=${at}`, aud)).json() as { seq: number }[];
    expect(toAt.map((e) => e.seq)).not.toContain(created.seq);
    const page = (await req('GET', `/api/admin/audit?limit=2&before=${byType[0]!.seq}`, aud)).json() as { seq: number }[];
    expect(page.every((e) => e.seq < byType[0]!.seq)).toBe(true);
    expect((await req('GET', '/api/admin/audit?actor=mallory', aud)).statusCode).toBe(400);
    const verify = (await req('POST', '/api/admin/audit/verify', aud)).json();
    expect(verify).toMatchObject({ ok: true });
    expect(verify.count).toBeGreaterThan(5);
    void tenantId;
    await req('DELETE', `/api/sessions/${s.id}`, docCookie);
  });
});
