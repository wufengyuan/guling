// Spec 013 AC2/AC3/AC7 against the compose PostgreSQL: the gateway's credential check, catalog routing and usage
// are bound to the instance's tenant. Synthetic tenants only.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats } from '@guling/core';
import { mintTestToken, testTokenKey } from './token.ts';
import { Database, PgAuditSink, PgModelInstanceAuth, PgModelRouteSource, PgUsageSink } from '@guling/db';
import { localDbConfig } from '@guling/db/local';
import { listenGateway, type Listening } from '../src/http.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const KEY = testTokenKey();
const db = new Database(localDbConfig('guling_gateway'));
const T = { a: '', b: '' };
const inst = { a: `gw-a-${randomUUID().slice(0, 8)}`, b: `gw-b-${randomUUID().slice(0, 8)}` };
let backend: Server;
let gw: Listening;

beforeAll(async () => {
  await db.withOwner(async (tx) => {
    for (const k of ['a', 'b'] as const) {
      const code = `gw-${k}-${randomUUID().slice(0, 8)}`;
      T[k] = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [code])).rows[0]!.id;
      const member = (await tx.query<{ id: string }>("insert into members (tenant_id, login, display_name, password_hash) values ($1, 'root', 'Root', 'x') returning id", [T[k]])).rows[0]!.id;
      await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status) values ($1, $2, 'k', 'v', 'd', 'h', 'ready')", [inst[k], T[k]]);
      await tx.query("insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, $2, 'sim', 'sim-orchestrator', false, $3)", [T[k], `only-${k}`, member]);
    }
  });
  backend = createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } })));
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    instances: new PgModelInstanceAuth(db),
    routes: new PgModelRouteSource(db),
    usage: new PgUsageSink(db),
    audit: new PgAuditSink(db),
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  gw = await listenGateway(svc, { sim: { url } }, 0, '127.0.0.1');
});
afterAll(async () => {
  await gw.close();
  await new Promise((r) => backend.close(r));
  await db.close();
});

const usageOf = async (tenant: string) => (await db.withTenant(tenant, (tx) => tx.query<{ model: string; requests: string }>('select model, requests from model_usage'))).rows;
// Both catalog names in the credential: the catalog lookup itself must keep tenants apart.
const call = (instance: string, model: string) =>
  fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${mintTestToken(KEY, instance, ['only-a', 'only-b'])}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) });

describe('REQ-MOD-001 网关按实例凭据识别租户（规格 013，真实数据库）', () => {
  it('each instance reaches only its own tenant\'s catalog; usage is counted per tenant and invisible to the other', async () => {
    expect((await call(inst.a, 'only-a')).status).toBe(200);
    expect((await call(inst.a, 'only-b')).status).toBe(404); // tenant B's model does not exist for tenant A
    expect((await call(inst.b, 'only-b')).status).toBe(200);
    expect(await usageOf(T.a)).toEqual([{ model: 'only-a', requests: '1' }]);
    expect(await usageOf(T.b)).toEqual([{ model: 'only-b', requests: '1' }]);
  });

  it('a stopped instance\'s credential and a credential for an unknown instance are refused (401)', async () => {
    await db.withOwner((tx) => tx.query("update kernel_instances set status = 'stopped' where id = $1", [inst.b]));
    expect((await call(inst.b, 'only-b')).status).toBe(401);
    expect((await call('gw-nobody-1', 'guling-default')).status).toBe(401);
  });
});

// Spec 024 AC8 (REQ-EGR-001, NFR-PRIV-002): an egress backend never receives an L3 marker or a marked synthetic value.
describe('NFR-PRIV-002 出域后端收到的请求中没有 L3 标记与合成 L3 值', () => {
  const NAME = '合成姓名乙';
  const seen: string[] = [];
  let cloud: Server;
  let local: Server;
  let g: Listening;
  const tenant = { id: '' };
  const instance = `gw-l3-${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const answer = (server: Server, record: boolean) =>
      server.on('request', (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          if (record) seen.push(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
        });
      });
    cloud = answer(createServer(), true);
    local = answer(createServer(), false);
    await new Promise<void>((r) => cloud.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
    await db.withOwner(async (tx) => {
      const code = `gw-l3-${randomUUID().slice(0, 8)}`;
      tenant.id = (await tx.query<{ id: string }>('insert into tenants (code, name, egress_allowed) values ($1, $1, true) returning id', [code])).rows[0]!.id;
      const member = (await tx.query<{ id: string }>("insert into members (tenant_id, login, display_name, password_hash) values ($1, 'root', 'Root', 'x') returning id", [tenant.id])).rows[0]!.id;
      await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status) values ($1, $2, 'k', 'v', 'd', 'h', 'ready')", [instance, tenant.id]);
      await tx.query("insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, 'cloud-m', 'cloud', 'c1', true, $2), ($1, 'local-m', 'sim', 'sim-orchestrator', false, $2)", [tenant.id, member]);
    });
    const svc = new ModelGatewayService({
      tokenKeys: KEY.keyFor,
      instances: new PgModelInstanceAuth(db),
      routes: new PgModelRouteSource(db),
      usage: new PgUsageSink(db),
      audit: new PgAuditSink(db),
      formats: compileFormats([]),
      backends: new Map([['sim', { egress: false }], ['cloud', { egress: true }]]) as never,
      defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
      supervisor: testSupervisor(),
    });
    g = await listenGateway(svc, { sim: { url: `http://127.0.0.1:${(local.address() as AddressInfo).port}/v1` }, cloud: { url: `http://127.0.0.1:${(cloud.address() as AddressInfo).port}/v1` } } as never, 0, '127.0.0.1');
  });
  afterAll(async () => {
    await g.close();
    await new Promise((r) => cloud.close(r));
    await new Promise((r) => local.close(r));
  });
  const post = (model: string, content: unknown) =>
    fetch(`${g.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${mintTestToken(KEY, instance, ['cloud-m', 'local-m'])}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'tool', tool_call_id: 'c1', content }] }) });

  it('NFR-PRIV-002 出域后端收到的请求中没有 L3 标记与合成 L3 值', async () => {
    for (const content of [`{"name":"⟦L3⟧${NAME}⟦/L3⟧"}`, JSON.stringify({ nested: `⟦L3⟧${NAME}⟦/L3⟧` }), '\\u27e6L3\\u27e7 escaped']) {
      const res = await post('cloud-m', content);
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code?: string; rules?: string[] } };
      expect(body.error).toMatchObject({ code: 'egress_denied' });
      expect(body.error.rules).toContain('l3-marker');
    }
    // The same content to an in-domain backend is not judged by the egress rules.
    expect((await post('local-m', `⟦L3⟧${NAME}⟦/L3⟧`)).status).toBe(200);
    // Neutralised brackets pass to the egress backend (no refusal loop from forged markers).
    expect((await post('cloud-m', '[L3]x[/L3]')).status).toBe(200);
    for (const body of seen) {
      expect(body).not.toContain('⟦');
      expect(body).not.toContain(NAME);
    }
  });
});
