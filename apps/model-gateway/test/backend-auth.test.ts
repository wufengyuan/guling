// Spec 022 AC2 (REQ-MOD-002): the key source of each backend — `none` (no Authorization), `tenant` (only the catalog
// entry's key_ref, through OpenBao), `platform` (read at start-up) — never mixed; a failed platform key read refuses to
// start; the key never appears in logs, error bodies or audits. Synthetic keys only.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import { ModelGatewayService, ModelKeySource, compileFormats, parseModelBackends, type AuditEvent, type ModelRoute } from '@guling/core';
import { listenGateway, type Listening } from '../src/http.ts';
import { loadPlatformKeys, PlatformKeyUnavailable } from '../src/platform-keys.ts';
import { testSupervisor } from './supervisor-fixture.ts';
import { mintTestToken, testTokenKey } from './token.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const INSTANCE = 'g-auth-1';
const TENANT_KEY = 'synthetic-tenant-key-0123456789';
const PLATFORM_KEY = 'synthetic-platform-key-9876543210';
const REF = `openbao:kv/guling/${T}/models/vendor-a`;
const seen: { model: string; headers: IncomingHttpHeaders }[] = [];
const logs: Record<string, unknown>[] = [];
const audits: AuditEvent[] = [];
let backend: Server;
let gw: Listening;

const routes: Record<string, ModelRoute> = {
  'none-ok': { backend: 'open', backendModel: 'm-none', egress: true, keyRef: null },
  'none-ref': { backend: 'open', backendModel: 'm-none', egress: true, keyRef: REF },
  'tenant-ok': { backend: 'keyed', backendModel: 'm-tenant', egress: true, keyRef: REF },
  'tenant-noref': { backend: 'keyed', backendModel: 'm-tenant', egress: true, keyRef: null },
  'platform-ok': { backend: 'plat', backendModel: 'm-platform', egress: true, keyRef: null },
  'platform-ref': { backend: 'plat', backendModel: 'm-platform', egress: true, keyRef: REF },
};

beforeAll(async () => {
  backend = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ model: (JSON.parse(raw) as { model: string }).model, headers: req.headers });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
  const svc = new ModelGatewayService({
    suite: testSuite(),
    tokenKeys: KEY.keyFor,
    modelKeys: new ModelKeySource({ read: async () => TENANT_KEY }),
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true, instanceClass: 'space' } : undefined) },
    routes: { get: async (_t, n) => routes[n], list: async () => Object.keys(routes) },
    usage: { add: async () => undefined },
    audit: { record: (e) => void audits.push(e) },
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false, auth: 'none', kind: 'sim' }], ['open', { egress: true, auth: 'none', kind: 'openai-compatible' }], ['keyed', { egress: true, auth: 'tenant', kind: 'openai-compatible' }], ['plat', { egress: true, auth: 'platform', kind: 'openai-compatible' }]]),
    platformKeys: new Map([['plat', PLATFORM_KEY]]),
    defaultLocal: { backend: 'sim', model: 'x' },
    supervisor: testSupervisor(),
    log: (e) => void logs.push(e),
  });
  gw = await listenGateway(svc, { sim: { url }, open: { url }, keyed: { url }, plat: { url } }, 0, '127.0.0.1', (e) => void logs.push(e));
});
afterAll(async () => {
  await gw.close();
  await new Promise((r) => backend.close(r));
});

const call = (model: string) => fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mintTestToken(KEY, INSTANCE, Object.keys(routes))}` }, body: JSON.stringify({ model, messages: [{ role: 'user', content: '普通问题' }] }) });

describe('REQ-MOD-002 后端密钥来源（规格 022 AC2）', () => {
  it('REQ-MOD-002 auth none / tenant / platform 请求头、来源混用 503、平台密钥读取失败拒绝启动、密钥不进日志', async () => {
    const bodies: string[] = [];
    // none: no Authorization at all.
    expect((await call('none-ok')).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ model: 'm-none' });
    expect(seen.at(-1)!.headers.authorization).toBeUndefined();
    // tenant: only the catalog entry's key_ref.
    expect((await call('tenant-ok')).status).toBe(200);
    expect(seen.at(-1)!.headers.authorization).toBe(`Bearer ${TENANT_KEY}`);
    // platform: the key read at start-up.
    expect((await call('platform-ok')).status).toBe(200);
    expect(seen.at(-1)!.headers.authorization).toBe(`Bearer ${PLATFORM_KEY}`);
    // Mixed or missing sources: 503 key_unavailable, nothing forwarded.
    const before = seen.length;
    for (const model of ['none-ref', 'tenant-noref', 'platform-ref']) {
      const r = await call(model);
      const text = await r.text();
      bodies.push(text);
      expect(r.status, model).toBe(503);
      expect((JSON.parse(text) as { error: { code: string } }).error.code, model).toBe('key_unavailable');
    }
    expect(seen.length).toBe(before);
    // Start-up: a failed platform key read refuses (the error names the backend, never a key).
    const file = parseModelBackends({ plat: { kind: 'openai-compatible', url: 'https://api.example.test/v1', egress: true, auth: 'platform' } }, { production: false, allowSim: false });
    await expect(loadPlatformKeys(file, async () => Promise.reject(new Error('permission denied')))).rejects.toBeInstanceOf(PlatformKeyUnavailable);
    await expect(loadPlatformKeys(file, async () => '')).rejects.toBeInstanceOf(PlatformKeyUnavailable);
    expect(await loadPlatformKeys(file, async (p) => (p === 'model-gateway/backends/plat' ? PLATFORM_KEY : ''))).toEqual(new Map([['plat', PLATFORM_KEY]]));
    // Never in logs, error bodies or audits.
    const everything = JSON.stringify([logs, bodies, audits]);
    expect(everything).not.toContain(PLATFORM_KEY);
    expect(everything).not.toContain(TENANT_KEY);
  });
});
