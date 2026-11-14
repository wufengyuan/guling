// Spec 010 end to end against the compose PostgreSQL: fake kernel → data plane (PEP) → mcp-kit connector, and
// write approvals back through the server. Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HandleService, RateLimiter } from '@guling/core';
import { Ed25519TokenSigner, HandleKeyring } from '@guling/crypto';
import { Database, PgHandleStore } from '@guling/db';
import { localDbConfig, localHandleMasterKey } from '@guling/db/local';
import { FakeKernelAdapter } from '@guling/kernel-contract';
import { composeDataPlane } from '@guling/data-plane';
import { createConnector, type CallerContext, type RunningConnector } from '@guling/mcp-kit';
import { wardConnector } from '@guling/mcp-kit/examples/hello-connector';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import { localTestLauncher } from './local-launcher.ts';
import { busPorts, busRuntime, startBus, testKeys, type BusKeys, type BusPorts } from './tool-bus-stack.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `bus-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
let app: FastifyInstance;
let deps: ServerDeps;
let db: Database;
let owner: Database;
let sim: SimModelServer;
let connector: RunningConnector;
let example: RunningConnector;
let bus: Awaited<ReturnType<typeof startBus>>;
let keys: BusKeys;
let ports: BusPorts;
let spaceId: string;
let tenantId: string;
let admin: string;
const seen: { tool: string; args: unknown; context: CallerContext; authorization?: string }[] = [];
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = (l: string, password: string) => app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: A.code, login: l, password } });

/** Synthetic ward system: own scope = only the member's patients. */
const PATIENTS = [
  { bed: '5-01', name: '合成患者甲', doctor: 'dr-x' },
  { bed: '5-02', name: '合成患者乙', doctor: 'dr-y' },
];

beforeAll(async () => {
  sim = await startSimModel();
  const config = localDbConfig();
  owner = new Database(config);
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  keys = testKeys();
  ports = await busPorts();
  connector = await createConnector({
    name: 'his',
    verifier: Ed25519TokenSigner.fromPem('data-plane', undefined, keys.dataPlane.publicPem),
    tools: [
      {
        name: 'bed_list',
        title: '病区床位',
        description: '列出床位与患者',
        kind: 'read',
        level: 'L3',
        fieldLevels: { 'beds[].bed': 'L1', 'beds[].name': 'L3' },
        inputSchema: {},
        handler: (args, context) => {
          seen.push({ tool: 'bed_list', args, context });
          const mine = PATIENTS.filter((p) => context.scope === 'space' || p.doctor === loginOf(context.memberId));
          return { beds: mine.map(({ bed, name }) => ({ bed, name })) };
        },
      },
      {
        name: 'order_note',
        title: '医嘱备注',
        description: '写入医嘱备注',
        kind: 'write',
        level: 'L1',
        inputSchema: { note: z.string() },
        handler: (args, context) => (seen.push({ tool: 'order_note', args, context }), { saved: true, approvalId: context.approvalId }),
      },
      {
        name: 'patient_find',
        title: '患者查询',
        description: '按床位列出患者（病历号以句柄返回）',
        kind: 'read',
        level: 'L3',
        fieldLevels: { 'patients[].bed': 'L2' },
        identifiers: { 'patients[].mrn': 'patient' },
        inputSchema: {},
        handler: () => ({ patients: PATIENTS.map((p, i) => ({ mrn: `SYN5000000${i}`, bed: p.bed })) }),
      },
      {
        name: 'patient_get',
        title: '患者详情',
        description: '按句柄取患者',
        kind: 'read',
        level: 'L2',
        handleParams: { patient: 'patient' },
        inputSchema: { patient: z.string() },
        handler: (args, context) => (seen.push({ tool: 'patient_get', args, context }), { found: true }),
      },
      { name: 'hidden_tool', title: '未开放', description: '未在白名单中', kind: 'read', level: 'L0', inputSchema: {}, handler: () => 'x' },
    ],
  }).listen();
  // The README example connector, unchanged (spec 010 AC5).
  example = await wardConnector(keys.dataPlane.publicPem).listen();
  const composed = composeServices(
    { appUrl: config.appUrl },
    { hosts: { '1.0.0': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, modelIds: ['sim-orchestrator'], workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')), ...busRuntime(keys, ports), adapterFor: () => new FakeKernelAdapter() },
    () => undefined,
    localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-bus-instances-'))),
  );
  deps = composed.deps;
  db = composed.db;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  bus = await startBus(deps, keys, ports, [{ name: 'his', url: connector.url }, { name: 'ward', url: example.url }]);
  admin = cookieOf(await login(A.admin, A.password));
  tenantId = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: admin } })).json().tenantId;
  spaceId = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie: admin }, payload: { name: '心内科' } })).json().id;
  await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie: admin }, payload: { kernelVersion: '1.0.0' } });
  for (const doctor of ['dr-x', 'dr-y']) {
    const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie: admin }, payload: { login: doctor, displayName: doctor, password: 'doctor-password-1' } })).json();
    members.set(m.id, doctor);
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie: admin }, payload: { roles: ['member'] } });
  }
  const v = (await app.inject({ method: 'GET', url: `/api/admin/spaces/${spaceId}/config`, headers: { cookie: admin } })).json();
  const put = await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/config`, headers: { cookie: admin }, payload: { revision: v.revision, config: { ...v.config, toolAllowlist: { member: ['his_bed_list', 'his_order_note', 'ward_bed_list', 'his_patient_find', 'his_patient_get'] }, defaultScope: 'own' } } });
  expect(put.statusCode).toBe(200);
});
afterAll(async () => {
  await bus?.close();
  await app?.close();
  await deps?.runtime.pool.shutdown();
  await db?.close();
  await owner?.close();
  await connector?.close();
  await example?.close();
  await sim?.close();
});

const members = new Map<string, string>();
const loginOf = (memberId: string) => members.get(memberId);
const eventsOf = async (sessionId: string) => (await deps.sessions.events.after(tenantId, sessionId, 0, 500)).map((e) => ({ type: e.type, ...e.payload }) as Record<string, unknown> & { type: string });
const toolAudits = async (sessionId: string) =>
  (await owner.withOwner((tx) => tx.query<{ type: string; payload: string }>("select type, payload from audit_events where target = $1 and type = 'tool.called' order by seq", [sessionId]))).rows.map((r) => JSON.parse(r.payload).after as Record<string, unknown>);

async function sessionOf(doctor: string) {
  const cookie = cookieOf(await login(doctor, 'doctor-password-1'));
  const s = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'clinical' } })).json();
  return { cookie, s };
}
const send = (cookie: string, sessionId: string, text: string) => app.inject({ method: 'POST', url: `/api/sessions/${sessionId}/messages`, headers: { cookie }, payload: { text } });

describe('REQ-DP-001/002 工具总线端到端（真实数据库 + 假内核 + 数据平面 + mcp-kit 连接器）', () => {
  it('a read goes through the PEP: own-scope rows, L3 fields redacted, no credential at the connector, audited, decision on the timeline', async () => {
    const { cookie, s } = await sessionOf('dr-x');
    await send(cookie, s.id, '[[call:mcp__guling__his_bed_list {}]]');
    await expect.poll(async () => (await eventsOf(s.id)).map((e) => e.type), { timeout: 10_000 }).toContain('turn.end');
    const update = (await eventsOf(s.id)).find((e) => e.type === 'tool.update' && String(e.output ?? '').includes('beds'));
    expect(JSON.parse(String(update!.output))).toEqual({ beds: [{ bed: '5-01', name: '[已裁剪：L3]' }] });
    const call = seen.findLast((c) => c.tool === 'bed_list')!;
    expect(call.context).toMatchObject({ tenantId, spaceId, sessionId: s.id, purpose: 'clinical', scope: 'own' });
    expect(JSON.stringify(call)).not.toContain('gls_');
    expect(await toolAudits(s.id)).toEqual([expect.objectContaining({ tool: 'his_bed_list', decision: 'redact', redacted: 1 })]);
    await expect.poll(async () => (await eventsOf(s.id)).find((e) => e.type === 'pep.decision')).toMatchObject({ tool: 'his_bed_list', decision: 'redact' });
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  });

  it('the README example connector is callable through the bus (spec 010 AC5)', async () => {
    const { cookie, s } = await sessionOf('dr-x');
    await send(cookie, s.id, '[[call:mcp__guling__ward_bed_list {"ward":"3 病区"}]]');
    await expect.poll(async () => (await eventsOf(s.id)).map((e) => e.type), { timeout: 10_000 }).toContain('turn.end');
    // Own scope: the example matches its synthetic doctors, none of whom is this member.
    const update = (await eventsOf(s.id)).find((e) => e.type === 'tool.update' && String(e.output ?? '').includes('beds'));
    expect(JSON.parse(String(update!.output))).toEqual({ beds: [] });
    expect(await toolAudits(s.id)).toEqual([expect.objectContaining({ tool: 'ward_bed_list', decision: 'redact' })]);
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  });

  it('two members on one instance reach the connector with their own identity', async () => {
    const x = await sessionOf('dr-x');
    const y = await sessionOf('dr-y');
    const before = seen.length;
    await Promise.all([send(x.cookie, x.s.id, '[[call:mcp__guling__his_bed_list {}]]'), send(y.cookie, y.s.id, '[[call:mcp__guling__his_bed_list {}]]')]);
    await expect.poll(() => seen.length - before, { timeout: 10_000 }).toBe(2);
    expect(seen.slice(before).map((c) => loginOf(c.context.memberId)).toSorted()).toEqual(['dr-x', 'dr-y']);
    expect(seen.slice(before).every((c) => c.context.sessionId === (loginOf(c.context.memberId) === 'dr-x' ? x.s.id : y.s.id))).toBe(true);
  });

  it('tools outside the allowlist are neither listed nor callable (deny audited); research sees only L0–L1 fields', async () => {
    const { cookie, s } = await sessionOf('dr-x');
    await send(cookie, s.id, '[[call:mcp__guling__his_hidden_tool {}]]');
    await expect.poll(async () => (await eventsOf(s.id)).map((e) => e.type), { timeout: 10_000 }).toContain('turn.end');
    expect(seen.some((c) => c.tool === 'hidden_tool')).toBe(false);
    const research = (await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose: 'research' } })).json();
    await send(cookie, research.id, '[[call:mcp__guling__his_bed_list {}]]');
    await expect.poll(async () => (await eventsOf(research.id)).map((e) => e.type), { timeout: 10_000 }).toContain('turn.end');
    const update = (await eventsOf(research.id)).find((e) => e.type === 'tool.update' && String(e.output ?? '').includes('beds'));
    expect(JSON.parse(String(update!.output))).toEqual({ beds: [{ bed: '5-01', name: '[已裁剪：L3]' }] });
    expect(await toolAudits(research.id)).toEqual([expect.objectContaining({ tool: 'his_bed_list', decision: 'redact' })]);
    // The kernel never saw it (not listed); called directly on the bus, the PEP refuses it and audits the refusal.
    const row = (await db.withTenant(tenantId, (tx) => tx.query<{ instance_id: string; member_id: string }>('select instance_id, member_id from sessions where id = $1', [s.id]))).rows[0]!;
    const credential = await deps.credentials.issue({ tenantId, memberId: row.member_id, spaceId, sessionId: s.id, instanceId: row.instance_id, parentSessionId: null });
    const direct = await fetch(`http://127.0.0.1:${ports.mcp}/mcp/i/${row.instance_id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-guling-session': credential },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'his_hidden_tool', arguments: {} } }),
    });
    expect(JSON.stringify(await direct.json())).toContain('空间未对你的角色开放此工具');
    expect(await toolAudits(s.id)).toEqual([expect.objectContaining({ tool: 'his_hidden_tool', decision: 'deny' })]);
  });

  it('REQ-APR-001/002 a write needs approval: pending → approve → executed once with the approval id → result delivered', async () => {
    const { cookie, s } = await sessionOf('dr-x');
    const before = seen.filter((c) => c.tool === 'order_note').length;
    await send(cookie, s.id, '[[call:mcp__guling__his_order_note {"note":"复查血钾"}]]');
    let todos: { id: string; kind: string; question: string }[] = [];
    await expect.poll(async () => (todos = (await app.inject({ method: 'GET', url: '/api/approvals', headers: { cookie } })).json()).length, { timeout: 10_000 }).toBe(1);
    expect(todos[0]).toMatchObject({ kind: 'write', question: expect.stringContaining('复查血钾') });
    expect(seen.filter((c) => c.tool === 'order_note').length).toBe(before); // nothing written yet
    const decided = await app.inject({ method: 'POST', url: `/api/approvals/${todos[0]!.id}/decision`, headers: { cookie }, payload: { action: 'approve' } });
    expect(decided.json()).toMatchObject({ status: 'approved' });
    await expect.poll(async () => (await eventsOf(s.id)).some((e) => e.type === 'user.message' && String(e.text).includes('已同意，执行结果')), { timeout: 10_000 }).toBe(true);
    const writes = seen.filter((c) => c.tool === 'order_note');
    expect(writes).toHaveLength(before + 1);
    expect(writes.at(-1)!.context.approvalId).toBe(todos[0]!.id);
    const chain = (await owner.withOwner((tx) => tx.query<{ type: string }>('select type from audit_events where target = $1 order by seq', [todos[0]!.id]))).rows.map((r) => r.type);
    expect(chain).toEqual(expect.arrayContaining(['approval.requested', 'approval.decided', 'tool.write-started', 'tool.write-executed']));
    // A second execution is impossible.
    const signer = Ed25519TokenSigner.fromPem('server', keys.server.privatePem, keys.server.publicPem);
    const again = await fetch(`http://127.0.0.1:${ports.dataPlaneInternal}/internal/v1/writes/${todos[0]!.id}/execute`, {
      method: 'POST',
      headers: { authorization: `Bearer ${signer.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: randomUUID(), approvalId: todos[0]!.id, tenantId }, 60)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId }),
    });
    expect(again.status).toBe(409);
  });
});

describe('REQ-DP-004 实体句柄（真实数据库，规格 012 AC2/AC4/AC6）', () => {
  it('handles reach the kernel, the mapping holds only ciphertext, the handle resolves back for this tenant only', async () => {
    const { cookie, s } = await sessionOf('dr-x');
    await send(cookie, s.id, '[[call:mcp__guling__his_patient_find {}]]');
    await expect.poll(async () => (await eventsOf(s.id)).map((e) => e.type), { timeout: 10_000 }).toContain('turn.end');
    const all = JSON.stringify(await eventsOf(s.id));
    expect(all).not.toMatch(/SYN5000000/);
    const out = (await eventsOf(s.id)).find((e) => e.type === 'tool.update' && String(e.output ?? '').includes('patients'));
    const handle = JSON.parse(String(out!.output)).patients[0].mrn as string;
    expect(handle).toMatch(/^h_[a-z2-7]{20}$/);
    const rows = (await owner.withOwner((tx) => tx.query<{ namespace: string; sealed: Buffer; scheme: number }>('select namespace, sealed, scheme from entity_handles where tenant_id = $1 and handle = $2', [tenantId, handle]))).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ namespace: 'his:patient', scheme: 1 });
    expect(rows[0]!.sealed.toString('latin1')).not.toContain('SYN5000000');
    // The handle as an argument: the connector receives the record number.
    await send(cookie, s.id, `[[call:mcp__guling__his_patient_get {"patient":"${handle}"}]]`);
    await expect.poll(() => seen.findLast((c) => c.tool === 'patient_get')?.args, { timeout: 10_000 }).toEqual({ patient: 'SYN50000000' });
    // Another tenant cannot resolve it (RLS + tenant keys).
    const svc = new HandleService({ keyring: new HandleKeyring(localHandleMasterKey()), store: new PgHandleStore(db) });
    const other = (await owner.withOwner((tx) => tx.query<{ id: string }>('select id from tenants where id <> $1 limit 1', [tenantId]))).rows[0]!.id;
    await expect(svc.resolveArgs(other, 'his', { patient: 'patient' }, { patient: handle })).rejects.toMatchObject({ message: '句柄无效' });
    expect((await svc.resolveArgs(tenantId, 'his', { patient: 'patient' }, { patient: handle })).args).toEqual({ patient: 'SYN50000000' });
    await app.inject({ method: 'DELETE', url: `/api/sessions/${s.id}`, headers: { cookie } });
  });

  it('a data plane with another master key refuses to start (fingerprint mismatch)', async () => {
    const wrong = composeDataPlane({
      db: { appUrl: localDbConfig().appUrl },
      serverInternalUrl: 'http://127.0.0.1:1',
      connectors: [],
      signingKeyPem: keys.dataPlane.privatePem,
      serverPublicKeyPem: keys.server.publicPem,
      mcp: { host: '127.0.0.1', port: 0 },
      internal: { host: '127.0.0.1', port: 0 },
      handleMasterKey: randomBytes(32),
    });
    try {
      await expect(wrong.start()).rejects.toThrow(/fingerprint/);
    } finally {
      await wrong.close();
    }
  });
});

const internal = (token: string, body: unknown, path = '/internal/v1/approvals') =>
  fetch(`http://127.0.0.1:${ports.serverInternal}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('REQ-DP-002 server 内部接口（规格 010 AC6/AC7）', () => {

  it('refuses tokens of the wrong type, subject or key, and contexts that do not match a live session', async () => {
    const dp = Ed25519TokenSigner.fromPem('data-plane', keys.dataPlane.privatePem, keys.dataPlane.publicPem);
    const tok = (over: Record<string, unknown> = {}) => dp.sign({ sub: 'data-plane', aud: 'guling-server', typ: 'internal', ...over }, 60);
    const { s } = await sessionOf('dr-y');
    const row = (await db.withTenant(tenantId, (tx) => tx.query<{ instance_id: string; member_id: string }>('select instance_id, member_id from sessions where id = $1', [s.id]))).rows[0]!;
    const context = { tenantId, memberId: row.member_id, spaceId, sessionId: s.id, instanceId: row.instance_id, parentSessionId: null };
    const body = { approvalId: randomUUID(), context, kind: 'question', question: '内部接口测试' };
    expect((await internal(tok({ typ: 'connector' }), body)).status).toBe(401);
    expect((await internal(tok({ sub: 'his' }), body)).status).toBe(401);
    expect((await internal(Ed25519TokenSigner.generate('data-plane').sign({ sub: 'data-plane', aud: 'guling-server', typ: 'internal' }, 60), body)).status).toBe(401);
    expect((await internal(tok(), { ...body, context: { ...context, instanceId: 'gother-instance-1' } })).status).toBe(403);
    const ok = await internal(tok(), body);
    expect(ok.status).toBe(201);
    // Idempotent on the approval id.
    expect(((await (await internal(tok(), body)).json()) as { approvalId: string }).approvalId).toBe(body.approvalId);
  });
});
