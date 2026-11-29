// Spec 039 against the compose PostgreSQL with the fake kernel and a stand-in for the personal hosts: placement per
// (member, space, purpose), quotas under concurrency, idle stop and reuse of retained data, turn markers, retention
// cleanup, the administrator / member endpoints and the tenant settings (AC1, AC9, AC10, AC11, AC16). Synthetic data.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { RateLimiter } from '@guling/core';
import { FakeKernelAdapter, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { Database } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';
import { localPersonalHosts, localTestLauncher } from './local-launcher.ts';

const suffix = randomUUID().slice(0, 8);
const A = { code: `pi-a-${suffix}`, admin: 'root', password: 'root-password-A1' };
const B = { code: `pi-b-${suffix}`, admin: 'root', password: 'root-password-B1' };
const H = [`pt-${suffix}-1`, `pt-${suffix}-2`];
const owner = new Database(localDbConfig());
let app: FastifyInstance;
let deps: ServerDeps;
let sim: SimModelServer;
let tools: ContractToolServer;
let hosts: ReturnType<typeof localPersonalHosts>;
let close: () => Promise<void>;
const cookies: Record<string, string> = {};
let spaceA = '';
let spaceB = '';
let tenantA = '';
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
const login = async (l: string, password: string, tenantCode: string) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode, login: l, password } }));
const create = (cookie: string, spaceId: string, purpose = 'clinical') => app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: { spaceId, purpose } });
const rowOf = async (id: string) => (await owner.withOwner((tx) => tx.query<{ status: string; data_retained: boolean; instance_class: string; member_id: string; purpose: string }>('select status, data_retained, instance_class, member_id, purpose from kernel_instances where id = $1', [id]))).rows[0];

beforeAll(async () => {
  sim = await startSimModel();
  tools = await startToolServer();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: A.code, tenantName: 'A', admin: A.admin, password: A.password });
  await bootstrap(config, { tenantCode: B.code, tenantName: 'B', admin: B.admin, password: B.password });
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-personal-'));
  hosts = localPersonalHosts(rootDir, H);
  const composed = composeServices(
    { appUrl: config.appUrl },
    {
      hosts: { '1.0.0': 'local' }, hostSecret: '', modelGatewayUrl: sim.url, workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')),
      ...busRuntime(testKeys(), { mcp: 1, mcpNonprod: 1, dataPlaneInternal: 1, serverInternal: 1 }), toolBusUrl: tools.url, adapterFor: () => new FakeKernelAdapter(),
      personal: {
        hosts: H.map((hostId) => ({ hostId, kernelVersion: '1.0.0', url: 'http://unused', secret: 'unused-secret-0123', supervisor: { verify: () => Promise.reject(new Error('unused')) } })),
        startTimeoutMs: 20_000, tenantMaxDefault: 8, diskQuotaDefaultMiB: 2048, allowDevForm: true, client: hosts, loopback: { modelGatewayUrl: sim.url, toolBusUrl: tools.url },
      },
    },
    (e) => {
      if (process.env.DEBUG_PERSONAL === '1' && (e.level === 'alert' || e.level === 'warn' || String(e.event).includes('failed'))) console.log(JSON.stringify(e).slice(0, 400));
    },
    localTestLauncher(rootDir),
  );
  deps = composed.deps;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: process.env.DEBUG_PERSONAL === '1' ? 'error' : 'silent' });
  close = async () => {
    await app.close();
    await deps.runtime.pool.shutdown();
    await composed.db.close();
    await owner.close();
    await sim.close();
    await tools.close();
  };
  cookies.adminA = await login(A.admin, A.password, A.code);
  cookies.adminB = await login(B.admin, B.password, B.code);
  tenantA = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: cookies.adminA } })).json().tenantId;
  for (const [cookie, code, set] of [[cookies.adminA, A.code, (id: string) => (spaceA = id)], [cookies.adminB, B.code, (id: string) => (spaceB = id)]] as const) {
    const spaceId = (await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { cookie }, payload: { name: '心内科（合成）' } })).json().id as string;
    set(spaceId);
    await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/kernel`, headers: { cookie }, payload: { kernelVersion: '1.0.0' } });
    for (const doctor of ['dr-a', 'dr-b']) {
      const m = (await app.inject({ method: 'POST', url: '/api/admin/members', headers: { cookie }, payload: { login: doctor, displayName: doctor, password: 'doctor-password-1' } })).json();
      await app.inject({ method: 'PUT', url: `/api/admin/spaces/${spaceId}/members/${m.id}`, headers: { cookie }, payload: { roles: ['member', 'doctor'] } });
      cookies[`${code === A.code ? 'a' : 'b'}-${doctor}`] = await login(doctor, 'doctor-password-1', code);
    }
  }
}, 120_000);
afterAll(async () => close?.());

describe('REQ-SES-010 个人实例（规格 039，server 与真实数据库）', () => {
  it('REQ-SES-010 不同成员与同一成员不同用途永不共用实例', async () => {
    const s1 = (await create(cookies['a-dr-a']!, spaceA, 'clinical')).json();
    const s2 = (await create(cookies['a-dr-a']!, spaceA, 'clinical')).json();
    const s3 = (await create(cookies['a-dr-a']!, spaceA, 'research')).json();
    const s4 = (await create(cookies['a-dr-b']!, spaceA, 'clinical')).json();
    const inst = await owner.withOwner((tx) => tx.query<{ id: string; instance_id: string }>('select id, instance_id from sessions where id = any($1)', [[s1.id, s2.id, s3.id, s4.id]]));
    const of = (id: string) => inst.rows.find((r) => r.id === id)!.instance_id;
    expect(of(s1.id)).toBe(of(s2.id));
    expect(new Set([of(s1.id), of(s3.id), of(s4.id)]).size).toBe(3);
    for (const id of [of(s1.id), of(s3.id), of(s4.id)]) expect((await rowOf(id))?.instance_class).toBe('personal');
    expect(hosts.calls.filter((c) => c.startsWith('pin '))).toHaveLength(1);
  });

  it('REQ-SES-010 同键只有一个 starting、ready 或 draining 的实例', async () => {
    const n = await owner.withOwner((tx) => tx.query<{ n: string }>("select count(*) n from kernel_instances where tenant_id = $1 and instance_class = 'personal' and status in ('starting','ready','draining') group by member_id, space_id, purpose having count(*) > 1", [tenantA]));
    expect(n.rows).toEqual([]);
  });

  it('REQ-TEN-002 管理员只能看到并停止本租户的个人实例', async () => {
    const listA = (await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: cookies.adminA } })).json();
    const personalA = listA.instances.filter((i: { instanceClass: string }) => i.instanceClass === 'personal');
    expect(personalA.length).toBeGreaterThanOrEqual(3);
    expect(listA.personalQuota).toMatchObject({ running: personalA.length, tenantMax: 8, memberMax: 3 });
    // A personal instance is listed once (with its member), never again as a shared row.
    const ids = listA.instances.map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    const listB = (await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: cookies.adminB } })).json();
    expect(listB.instances.map((i: { id: string }) => i.id)).not.toContain(personalA[0].id);
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${personalA[0].id}/stop`, headers: { cookie: cookies.adminB } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${personalA[0].id}/stop`, headers: { cookie: cookies['a-dr-a']! } })).statusCode).toBe(403);
    const research = personalA.find((i: { purpose: string }) => i.purpose === 'research');
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${research.id}/stop`, headers: { cookie: cookies.adminA } })).statusCode).toBe(204);
    expect(await rowOf(research.id)).toMatchObject({ status: 'stopped', data_retained: true });
  });

  it('REQ-SES-010 冷启动复用停止的实例行与保留数据', async () => {
    const stopped = (await owner.withOwner((tx) => tx.query<{ id: string }>("select id from kernel_instances where tenant_id = $1 and instance_class = 'personal' and purpose = 'research' and data_retained", [tenantA]))).rows[0]!.id;
    const res = await create(cookies['a-dr-a']!, spaceA, 'research');
    if (res.statusCode !== 201) console.log('DEBUG reuse', res.body);
    const s = res.json();
    const row = (await owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [s.id]))).rows[0]!;
    expect(row.instance_id).toBe(stopped);
    expect((await rowOf(stopped))?.status).toBe('ready');
  });

  it('REQ-TEN-002 成员只能重启本人的实例', async () => {
    const mine = (await app.inject({ method: 'GET', url: '/api/me/instances', headers: { cookie: cookies['a-dr-b']! } })).json() as { id: string; memberId: string }[];
    expect(mine.length).toBe(1);
    const others = (await app.inject({ method: 'GET', url: '/api/me/instances', headers: { cookie: cookies['a-dr-a']! } })).json() as { id: string }[];
    expect(others.map((o) => o.id)).not.toContain(mine[0]!.id);
    expect((await app.inject({ method: 'POST', url: `/api/me/instances/${others[0]!.id}/restart`, headers: { cookie: cookies['a-dr-b']! } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/me/instances/${mine[0]!.id}/restart`, headers: { cookie: cookies['a-dr-b']! } })).statusCode).toBe(204);
    expect(hosts.calls).toContain(`restart ${mine[0]!.id}`);
  });

  it('REQ-SES-010 管理员重启个人实例保留数据并使用当前组合', async () => {
    const id = ((await app.inject({ method: 'GET', url: '/api/me/instances', headers: { cookie: cookies['a-dr-b']! } })).json() as { id: string }[])[0]!.id;
    const before = hosts.calls.length;
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${id}/restart`, headers: { cookie: cookies.adminA } })).statusCode).toBe(204);
    expect(hosts.calls.slice(before)).toEqual([`restart ${id}`]);
    expect(hosts.data.get(id)).toBeDefined();
    const audit = await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'instance.restarted' and target = $2", [tenantA, id]));
    expect(audit.rows.map((r) => JSON.parse(r.payload).after?.by ?? JSON.parse(r.payload).by)).toEqual(['member', 'admin']);
  });

  it('REQ-AUD-001 停止与重启的审计失败即拒绝', async () => {
    const id = ((await app.inject({ method: 'GET', url: '/api/me/instances', headers: { cookie: cookies['a-dr-b']! } })).json() as { id: string }[])[0]!.id;
    const sessions = deps.sessions as unknown as { audit: { record: (e: unknown) => Promise<void> } };
    const original = sessions.audit.record;
    sessions.audit.record = async () => {
      throw new Error('audit down');
    };
    try {
      const before = hosts.calls.length;
      expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${id}/stop`, headers: { cookie: cookies.adminA } })).statusCode).toBe(503);
      expect((await app.inject({ method: 'POST', url: `/api/me/instances/${id}/restart`, headers: { cookie: cookies['a-dr-b']! } })).statusCode).toBe(503);
      expect(hosts.calls.length).toBe(before);
    } finally {
      sessions.audit.record = original;
    }
  });

  it('REQ-SES-010 并发建会话不超出名额与宿主容量', async () => {
    // Tenant B: one personal instance per member.
    expect((await app.inject({ method: 'PUT', url: '/api/admin/tenant/personal-instances', headers: { cookie: cookies.adminB }, payload: { tenantMax: null, memberMax: 1, idleMinutes: 30, diskQuotaMiB: null } })).statusCode).toBe(200);
    const results = await Promise.all(['clinical', 'research', 'qc_audit'].map((p) => create(cookies['b-dr-a']!, spaceB, p)));
    const codes = results.map((r) => r.statusCode).toSorted();
    if (codes.includes(500)) console.log('DEBUG', results.map((r) => r.body));
    expect(codes).toEqual([201, 429, 429]);
    for (const r of results.filter((x) => x.statusCode === 429)) expect(r.json().code).toBe('personal-instance-limit');
    const refused = (await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: cookies.adminB } })).json().personalQuota.refused;
    expect(refused['personal-instance-limit']).toBe(2);
  });

  it('REQ-SES-010 空闲达到时长即停止且会话可恢复', async () => {
    const id = ((await app.inject({ method: 'GET', url: '/api/me/instances', headers: { cookie: cookies['a-dr-b']! } })).json() as { id: string }[])[0]!.id;
    await owner.withOwner((tx) => tx.query("update kernel_instances set started_at = now() - interval '2 hours', last_turn_ended_at = now() - interval '40 minutes' where id = $1", [id]));
    await deps.runtime.personal!.maintain();
    expect(await rowOf(id)).toMatchObject({ status: 'stopped', data_retained: true });
    // The next session of the key cold-starts the same instance with its data.
    const s = (await create(cookies['a-dr-b']!, spaceA, 'clinical')).json();
    expect((await owner.withOwner((tx) => tx.query<{ instance_id: string }>('select instance_id from sessions where id = $1', [s.id]))).rows[0]!.instance_id).toBe(id);
  });

  it('REQ-SES-010 server 启动清除全部租户的回合标记', async () => {
    await owner.withOwner((tx) => tx.query("update sessions set turn_id = gen_random_uuid(), turn_started_at = now() where status = 'active' and tenant_id = $1", [tenantA]));
    expect(await deps.runtime.personal!.clearTurnMarkers()).toBeGreaterThan(0);
    const left = await owner.withOwner((tx) => tx.query<{ n: string }>('select count(*) n from sessions where turn_id is not null'));
    expect(left.rows[0]!.n).toBe('0');
  });

  it('REQ-SES-009 保留期清理删除实例数据', async () => {
    const id = ((await app.inject({ method: 'GET', url: '/api/me/instances', headers: { cookie: cookies['a-dr-b']! } })).json() as { id: string }[])[0]!.id;
    expect((await app.inject({ method: 'POST', url: `/api/admin/instances/${id}/stop`, headers: { cookie: cookies.adminA } })).statusCode).toBe(204);
    // The archiver deleted every session row of the instance (REQ-SES-009).
    await owner.withOwner(async (tx) => {
      // Test-only stand-in for purge_session (session_events is append-only): triggers off in this transaction.
      await tx.query('set local session_replication_role = replica');
      for (const t of ['session_events', 'approvals', 'break_glass', 'kernel_credentials']) await tx.query(`delete from ${t} where session_id in (select id from sessions where instance_id = $1)`, [id]);
      await tx.query('delete from sessions where instance_id = $1', [id]);
    });
    await deps.runtime.personal!.maintain();
    expect(hosts.calls).toContain(`remove ${id} keep=false`);
    expect(await rowOf(id)).toMatchObject({ status: 'stopped', data_retained: false });
    // Nothing left to clean: the next round does not ask the host again.
    const before = hosts.calls.length;
    await deps.runtime.personal!.maintain();
    expect(hosts.calls.slice(before).filter((c) => c.includes(id))).toEqual([]);
  });

  it('REQ-TEN-002 只有租户管理员能读写个人实例设置', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/tenant/personal-instances', headers: { cookie: cookies['a-dr-a']! } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/admin/tenant/personal-instances', headers: { cookie: cookies['a-dr-a']! }, payload: { tenantMax: 2, memberMax: 1, idleMinutes: 5, diskQuotaMiB: null } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/admin/tenant/personal-instances', headers: { cookie: cookies.adminA } })).json()).toEqual({ tenantMax: null, memberMax: 3, idleMinutes: 30, diskQuotaMiB: null, platformReviewTrialMembers: [] });
  });

  it('REQ-SES-010 个人实例设置的范围校验', async () => {
    for (const bad of [{ tenantMax: 1001, memberMax: 1, idleMinutes: 30, diskQuotaMiB: null }, { tenantMax: null, memberMax: 21, idleMinutes: 30, diskQuotaMiB: null }, { tenantMax: null, memberMax: 3, idleMinutes: 4, diskQuotaMiB: null }, { tenantMax: null, memberMax: 3, idleMinutes: 30, diskQuotaMiB: 100 }]) {
      expect((await app.inject({ method: 'PUT', url: '/api/admin/tenant/personal-instances', headers: { cookie: cookies.adminA }, payload: bad })).statusCode, JSON.stringify(bad)).toBe(400);
    }
  });

  it('REQ-AUD-001 个人实例设置修改写审计，失败即拒绝', async () => {
    const r = await app.inject({ method: 'PUT', url: '/api/admin/tenant/personal-instances', headers: { cookie: cookies.adminA }, payload: { tenantMax: 6, memberMax: 2, idleMinutes: 45, diskQuotaMiB: 1024 } });
    expect(r.json()).toEqual({ tenantMax: 6, memberMax: 2, idleMinutes: 45, diskQuotaMiB: 1024, platformReviewTrialMembers: [] });
    const audit = await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'tenant.personal-settings-changed' order by seq desc limit 1", [tenantA]));
    expect(JSON.parse(audit.rows[0]!.payload)).toMatchObject({ before: { memberMax: 3, idleMinutes: 30 }, after: { tenantMax: 6, memberMax: 2, idleMinutes: 45, diskQuotaMiB: 1024 } });
  });
  it('REQ-SES-010 回合标记写入失败即不开始回合', async () => {
    const s = (await create(cookies['a-dr-a']!, spaceA, 'clinical')).json() as { id: string };
    const cfg = (deps.sessions as unknown as { config: { personal: { turns: { begin: (t: string, id: string) => Promise<void> } } } }).config.personal;
    const original = cfg.turns.begin;
    cfg.turns.begin = async () => {
      throw new Error('database unavailable');
    };
    const marker = `NO-TURN-${randomUUID().slice(0, 6)}`;
    try {
      await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: cookies['a-dr-a']! }, payload: { text: `[[say:${marker}]]` } });
      await new Promise((r) => setTimeout(r, 1500));
    } finally {
      cfg.turns.begin = original;
    }
    // The kernel never saw the message: the model received nothing with the marker; the turn failed.
    expect(sim.requests.some((x) => JSON.stringify(x.body).includes(marker))).toBe(false);
    const events = await owner.withOwner((tx) => tx.query<{ type: string }>("select type from session_events where session_id = $1 and type = 'turn.failed'", [s.id]));
    expect(events.rowCount).toBe(1);
  });

  it('REQ-SES-010 回合超过最长时长即取消', async () => {
    const s = (await create(cookies['a-dr-a']!, spaceA, 'clinical')).json() as { id: string };
    const cfg = (deps.sessions as unknown as { config: { personal: { turnTimeoutMs?: number } } }).config.personal;
    cfg.turnTimeoutMs = 400;
    try {
      await app.inject({ method: 'POST', url: `/api/sessions/${s.id}/messages`, headers: { cookie: cookies['a-dr-a']! }, payload: { text: '[[wait:5000]] [[say:too-late]]' } });
      let audited = 0;
      for (let i = 0; i < 40 && audited === 0; i++) {
        await new Promise((r) => setTimeout(r, 250));
        audited = (await owner.withOwner((tx) => tx.query("select 1 from audit_events where tenant_id = $1 and type = 'session.turn-timeout' and target = $2", [tenantA, s.id]))).rowCount ?? 0;
      }
      expect(audited).toBe(1);
      // The marker is cleared once the cancelled turn ends.
      let marker: string | null = 'x';
      for (let i = 0; i < 40 && marker !== null; i++) {
        await new Promise((r) => setTimeout(r, 250));
        marker = (await owner.withOwner((tx) => tx.query<{ turn_id: string | null }>('select turn_id from sessions where id = $1', [s.id]))).rows[0]!.turn_id;
      }
      expect(marker).toBeNull();
    } finally {
      delete cfg.turnTimeoutMs;
    }
  });

  it('REQ-SES-010 实例列表带宿主报告的内存与磁盘用量', async () => {
    const list = (await app.inject({ method: 'GET', url: '/api/admin/instances', headers: { cookie: cookies.adminA } })).json() as { instances: { instanceClass: string; status: string; memoryBytes: number | null; dataUsedBytes: number | null }[] };
    const ready = list.instances.filter((i) => i.instanceClass === 'personal' && i.status === 'ready');
    expect(ready.length).toBeGreaterThan(0);
    expect(ready.every((i) => i.memoryBytes === 1234 && i.dataUsedBytes === 4096)).toBe(true);
  });
});
