// Spec 020 AC7 (NFR-SEC-003) against the compose PostgreSQL with the fake kernel: when the tenant KEK cannot be used and
// the DEK cache misses, reads answer 503 crypto-unavailable (a list fails as a whole), writes do not happen, new sessions
// and messages are refused before the kernel sees anything, instruction edits are refused and the content is unchanged;
// an integrity failure answers 500 crypto-integrity and alerts; nothing ever falls back to plaintext.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { cryptoUnavailable, RateLimiter, type DekWrapper, type TenantHmac, type TenantKeyring } from '@guling/core';
import { FakeKernelAdapter, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { Database } from '@guling/db';
import { localDbConfig, localKekDir } from '@guling/db/local';
import { FileDekWrapper, FileTenantHmac } from '@guling/secrets';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { buildApp } from '../src/app.ts';
import { bootstrap } from '../src/bootstrap.ts';
import { composeServices } from '../src/composition.ts';
import type { ServerDeps } from '../src/context.ts';
import { localTestLauncher } from './local-launcher.ts';
import { busRuntime, testKeys } from './tool-bus-stack.ts';

/** The test runner's file KEK, switchable to "Transit refuses / unreachable". */
let down = false;
const file = new FileDekWrapper(localKekDir(), 'columns');
const columns: DekWrapper = {
  purpose: 'columns',
  generate: (t) => (down ? Promise.reject(cryptoUnavailable(new Error('503'))) : file.generate(t)),
  unwrap: (t, w) => (down ? Promise.reject(cryptoUnavailable(new Error('connect ECONNREFUSED'))) : file.unwrap(t, w)),
  minDecryptionVersion: (t) => (down ? Promise.reject(cryptoUnavailable(new Error('timeout'))) : file.minDecryptionVersion(t)),
};
const fileHmac = new FileTenantHmac(localKekDir());
const hmac: TenantHmac = { hmac: (t, d) => (down ? Promise.reject(cryptoUnavailable(new Error('403'))) : fileHmac.hmac(t, d)) };

const T = { code: `cfc-${randomUUID().slice(0, 8)}`, admin: 'root', password: 'root-password-C1' };
const owner = new Database(localDbConfig());
const logs: Record<string, unknown>[] = [];
let app: FastifyInstance;
let deps: ServerDeps;
let keys: TenantKeyring;
let sim: SimModelServer;
let tools: ContractToolServer;
let close: () => Promise<void>;
let cookie = '';
let adminCookie = '';
let tenantId = '';
let spaceId = '';
let sessionId = '';

const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });
const count = async () => (await owner.withOwner((tx) => tx.query<{ n: number }>('select (select count(*) from sessions where tenant_id = $1)::int + (select count(*) from session_events where tenant_id = $1)::int as n', [tenantId]))).rows[0]!.n;
/** Transit down and the cache cold (a restarted process, or the 1-hour entry expired). */
const outage = () => {
  down = true;
  keys.evictTenant(tenantId);
};
const restore = () => {
  down = false;
};

beforeAll(async () => {
  sim = await startSimModel();
  tools = await startToolServer();
  const config = localDbConfig();
  await bootstrap(config, { tenantCode: T.code, tenantName: 'C', admin: T.admin, password: T.password });
  const composed = composeServices(
    { appUrl: config.appUrl },
    {
      hosts: { '1.0.0': 'local' },
      hostSecret: '',
      modelGatewayUrl: sim.url,
      workspaceRoot: mkdtempSync(join(tmpdir(), 'guling-ws-')),
      ...busRuntime(testKeys(), { mcp: 1, mcpNonprod: 1, dataPlaneInternal: 1, serverInternal: 1 }),
      toolBusUrl: tools.url,
      adapterFor: () => new FakeKernelAdapter(),
      envelope: { columns, hmac },
    },
    (e) => logs.push(e),
    localTestLauncher(mkdtempSync(join(tmpdir(), 'guling-fake-instances-'))),
  );
  deps = composed.deps;
  keys = composed.columnKeys;
  deps.loginLimiter = new RateLimiter(1000);
  app = await buildApp(deps, { cookieSecure: false, logLevel: 'silent' });
  close = async () => {
    await app.close();
    await deps.runtime.pool.shutdown();
    await composed.db.close();
    await owner.close();
    await sim.close();
    await tools.close();
  };
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: T.code, login: T.admin, password: T.password } });
  cookie = `guling_session=${login.cookies.find((c) => c.name === 'guling_session')!.value}`;
  tenantId = (await req('GET', '/api/me')).json().tenantId;
  spaceId = (await req('POST', '/api/admin/spaces', { name: '加密故障（合成）' })).json().id;
  expect((await req('PUT', `/api/admin/spaces/${spaceId}/kernel`, { kernelVersion: '1.0.0' })).statusCode).toBe(200);
  const doctor = (await req('POST', '/api/admin/members', { login: 'cfc-doc', displayName: '合成医生', password: 'doctor-password-1' })).json();
  expect((await req('PUT', `/api/admin/spaces/${spaceId}/members/${doctor.id}`, { roles: ['member', 'doctor'] })).statusCode).toBe(200);
  const asDoctor = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: T.code, login: 'cfc-doc', password: 'doctor-password-1' } });
  adminCookie = cookie;
  cookie = `guling_session=${asDoctor.cookies.find((c) => c.name === 'guling_session')!.value}`;
  const s = await req('POST', '/api/sessions', { spaceId, purpose: 'clinical' });
  expect(s.statusCode).toBe(201);
  sessionId = s.json().id;
  expect((await req('POST', `/api/sessions/${sessionId}/messages`, { text: '[[say:合成回答]] 合成问题' })).statusCode).toBe(202);
  for (let i = 0; i < 150 && !(await deps.sessions.events.after(tenantId, sessionId, 0, 100)).some((e) => e.type === 'turn.end'); i++) await new Promise((r) => setTimeout(r, 100));
}, 60_000);
afterAll(async () => {
  restore();
  await close?.();
});

describe('NFR-SEC-003 加密失败即拒绝（规格 020 AC7）', () => {
  it('Transit down with a cold cache: reads 503 crypto-unavailable, the session list fails as a whole', async () => {
    outage();
    try {
      const one = await req('GET', `/api/sessions/${sessionId}`);
      expect(one.statusCode).toBe(503);
      expect(one.json()).toMatchObject({ code: 'crypto-unavailable', message: '加密服务暂不可用，请稍后重试' });
      const list = await req('GET', '/api/sessions');
      expect(list.statusCode).toBe(503);
      expect(list.json().code).toBe('crypto-unavailable');
    } finally {
      restore();
    }
    expect((await req('GET', `/api/sessions/${sessionId}`)).statusCode).toBe(200);
  });

  it('new sessions and messages are refused before the kernel sees anything (no row, no event)', async () => {
    const before = await count();
    outage();
    try {
      const created = await req('POST', '/api/sessions', { spaceId, purpose: 'clinical' });
      expect(created.statusCode).toBe(503);
      expect(created.json().code).toBe('crypto-unavailable');
      const sent = await req('POST', `/api/sessions/${sessionId}/messages`, { text: '[[say:不应出现]] 合成问题二' });
      expect(sent.statusCode).toBe(503);
      expect(sent.json().code).toBe('crypto-unavailable');
    } finally {
      restore();
    }
    expect(await count()).toBe(before);
  });

  it('instruction edits: Transit HMAC refused → 503 and neither the content nor the audit changes', async () => {
    const doctorCookie = cookie;
    cookie = adminCookie;
    try {
      await instructionCase();
    } finally {
      cookie = doctorCookie;
    }
  });
});

async function instructionCase(): Promise<void> {
  {
    expect((await req('PUT', `/api/instructions/space/${spaceId}`, { content: '合成约定：第一版' })).statusCode).toBe(204);
    const audits = async () => (await owner.withOwner((tx) => tx.query<{ n: number }>("select count(*)::int as n from audit_events where tenant_id = $1 and type = 'instructions.updated'", [tenantId]))).rows[0]!.n;
    const n = await audits();
    down = true;
    try {
      const r = await req('PUT', `/api/instructions/space/${spaceId}`, { content: '合成约定：第二版' });
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('crypto-unavailable');
    } finally {
      restore();
    }
    expect((await req('GET', `/api/instructions/space/${spaceId}`)).json().content).toBe('合成约定：第一版');
    expect(await audits()).toBe(n);
    const payload = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'instructions.updated' order by seq desc limit 1", [tenantId]))).rows[0]!.payload;
    expect(Object.keys(JSON.parse(payload).after).toSorted()).toEqual(['bytes', 'hmacSha256', 'kekVersion']);
  }
}

describe('NFR-SEC-003 轮次中途无法加密事件（规格 020 M6）', () => {
  it('a titled session, cold DEK cache, Transit refusing mid-turn: the turn is cancelled and the session interrupted (crypto-unavailable), never left running', async () => {
    const created = await req('POST', '/api/sessions', { spaceId, purpose: 'clinical' });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    // The slow tool keeps the turn open while Transit goes down; its result event can then not be encrypted.
    expect((await req('POST', `/api/sessions/${id}/messages`, { text: '[[call:*slow {"ms":4000}]] 合成长问题' })).statusCode).toBe(202);
    await expect.poll(async () => (await deps.sessions.events.after(tenantId, id, 0, 100)).some((e) => e.type === 'tool.call'), { timeout: 15_000 }).toBe(true);
    const titled = (await owner.withOwner((tx) => tx.query<{ titled: boolean }>('select title_enc is not null as titled from sessions where id = $1', [id]))).rows[0]!.titled;
    expect(titled).toBe(true);
    const status = async () => (await owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [id]))).rows[0]!.status;
    expect(await status()).toBe('active');
    outage();
    try {
      await expect.poll(status, { timeout: 30_000, interval: 200 }).toBe('interrupted');
    } finally {
      restore();
    }
    expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'session.event-lost', sessionId: id, reason: 'crypto-unavailable' }));
    const audit = (await owner.withOwner((tx) => tx.query<{ payload: string }>("select payload from audit_events where tenant_id = $1 and type = 'session.interrupted' and target = $2", [tenantId, id]))).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.payload).after).toMatchObject({ reason: 'crypto-unavailable' });
    expect(logs.some((l) => l.event === 'session.interrupt-failed' && l.sessionId === id)).toBe(false);
  }, 60_000);
});

describe('NFR-SEC-003 恢复放弃时无法解密（规格 020 M6、规格 009 M3）', () => {
  it('a recovery given up with a cold DEK cache and Transit refusing still interrupts the titled active session and a starting one', async () => {
    const ids: string[] = [];
    for (const text of ['[[say:合成回答一]] 合成恢复问题一', '[[say:合成回答二]] 合成恢复问题二']) {
      const created = await req('POST', '/api/sessions', { spaceId, purpose: 'clinical' });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      expect((await req('POST', `/api/sessions/${id}/messages`, { text })).statusCode).toBe(202);
      await expect.poll(async () => (await deps.sessions.events.after(tenantId, id, 0, 100)).some((e) => e.type === 'turn.end'), { timeout: 15_000 }).toBe(true);
      ids.push(id);
    }
    const rows = async () => (await owner.withOwner((tx) => tx.query<{ id: string; status: string; instance_id: string; titled: boolean }>('select id, status, instance_id, title_enc is not null as titled from sessions where id = any($1) order by id', [ids]))).rows;
    const before = await rows();
    expect(before.every((r) => r.titled && r.status === 'active')).toBe(true);
    const instanceId = before[0]!.instance_id;
    expect(before.every((r) => r.instance_id === instanceId)).toBe(true);
    // The second one as if it were still starting (spec 009: recovery covers both).
    await owner.withOwner((tx) => tx.query("update sessions set status = 'starting' where id = $1", [ids[1]]));
    // The recovery deadline fires (spec 009 review M3) while the column keys cannot be used.
    const internals = deps.sessions as unknown as { onRecovering(t: string, i: string): Promise<void>; abandonRecovery(t: string, s: string, r: string): Promise<void> };
    await internals.onRecovering(tenantId, instanceId);
    outage();
    try {
      for (const id of ids) await internals.abandonRecovery(tenantId, id, 'deadline');
    } finally {
      restore();
    }
    expect((await rows()).map((r) => r.status)).toEqual(['interrupted', 'interrupted']);
    for (const id of ids) expect(logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'session.recovery-abandoned', sessionId: id }));
    expect(logs.some((l) => l.event === 'session.interrupt-failed' && ids.includes(l.sessionId as string))).toBe(false);
  }, 60_000);
});

describe('NFR-SEC-003 完整性失败（规格 020 AC7）', () => {

  it('an integrity failure (changed ciphertext byte) answers 500 crypto-integrity, alerts with ids only, never returns plaintext', async () => {
    await expect.poll(async () => (await req('GET', `/api/sessions/${sessionId}`)).json().title, { timeout: 5_000 }).toBeTruthy();
    await owner.withOwner((tx) => tx.query('update sessions set title_enc = set_byte(title_enc, 30, get_byte(title_enc, 30) # 1) where id = $1', [sessionId]));
    const r = await req('GET', `/api/sessions/${sessionId}`);
    expect(r.statusCode).toBe(500);
    expect(r.json()).toMatchObject({ code: 'crypto-integrity', message: '数据完整性校验失败，已告警' });
    const alert = logs.find((l) => l.event === 'crypto.integrity-failed');
    expect(alert).toMatchObject({ level: 'alert', tenantId, table: 'sessions', column: 'title', rowKey: sessionId });
    expect(JSON.stringify(logs)).not.toContain('合成问题');
  });
});
