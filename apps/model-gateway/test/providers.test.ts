// Spec 054: discovery and connection tests (`POST /internal/providers`) and the tenant provider address rule. The URL and
// key come from the tenant's own rows; only the server's `model-provider` token is accepted; public addresses only
// (outside compose-dev). Synthetic keys and hosts only.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateServiceTokenSigner, testSuite } from '@guling/crypto';
import { ModelGatewayService, ModelKeySource, compileFormats, type ModelRoute } from '@guling/core';
import { backendRequest, providerAddress, providerAddresses, type BackendRequest } from '../src/backend-address.ts';
import { listenInternal, peerVerifiers } from '../src/internal.ts';
import type { Listening } from '../src/http.ts';
import { providerProbe } from '../src/providers.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const DOCTOR = '33333333-3333-4333-8333-333333333333';
const NURSE = '44444444-4444-4444-8444-444444444444';
const suite = testSuite();
const server = generateServiceTokenSigner(suite, 'server');
const dp = generateServiceTokenSigner(suite, 'data-plane');
const seen: { url: string; headers: Record<string, unknown>; body?: string }[] = [];

let upstream: Server;
let upstreamUrl: string;
let internal: Listening;
const keys = new Map([[`guling/${A}/models/tp-m-doc00001`, 'sk-synthetic-a'], [`guling/${A}/models/tp-deepseek`, 'sk-synthetic-a'], [`guling/${B}/models/tp-deepseek`, 'sk-synthetic-b']]);

beforeAll(async () => {
  upstream = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, ...(body === '' ? {} : { body }) });
      if (req.headers.authorization !== 'Bearer sk-synthetic-a') return void res.writeHead(401).end('{"error":"echo of secret request"}');
      if (req.url === '/v1/models') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'bad id' }] }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'p' } }] }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const providers: Record<string, Record<string, { url: string; kind: string; keyVersion: number }>> = { [A]: { deepseek: { url: upstreamUrl, kind: 'deepseek', keyVersion: 1 } }, [B]: { deepseek: { url: upstreamUrl, kind: 'deepseek', keyVersion: 1 } } };
  const routes: Record<string, Record<string, ModelRoute>> = { [A]: { 'deepseek.deepseek-chat': { backend: 'tp-deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-deepseek`, provider: providers[A]!.deepseek! } } };
  const probe = providerProbe({
    routes: { get: async (t, n) => routes[t]?.[n], provider: async (t, id) => providers[t]?.[id], memberProvider: async (t, id) => (t === A && id === 'doc00001' ? { memberId: DOCTOR, url: upstreamUrl, kind: 'openai-compatible', keyVersion: 1 } : undefined) },
    keys: new ModelKeySource({ read: async (p) => keys.get(p) ?? Promise.reject(new Error('missing')) }),
    platformKeys: new Map(),
    backends: {},
    meta: new Map(),
    egressEnabled: true,
    dev: true,
    // The loopback test upstream needs the compose-dev address allowance.
    request: (url: string, o: BackendRequest) => backendRequest(url, { ...o, ...(o.provider === undefined ? {} : { provider: { allowPrivate: true } }) }),
    log: () => undefined,
  });
  const svc = new ModelGatewayService({ suite, tokenKeys: () => undefined, instances: { lookup: async () => undefined }, routes: { get: async () => undefined, list: async () => [] }, usage: { add: async () => undefined }, audit: { record: () => undefined }, formats: compileFormats([]), backends: new Map([['sim', { egress: false, kind: 'sim', auth: 'none' }]]), defaultLocal: { backend: 'sim', model: 'x' }, supervisor: testSupervisor() });
  internal = await listenInternal({ host: '127.0.0.1', port: 0, svc, supervisor: testSupervisor(), instances: { lookup: async () => undefined }, verifiers: peerVerifiers(suite, () => ({ ed25519: dp.exportPem().publicPem, serverEd25519: server.exportPem().publicPem })), audit: { record: () => undefined }, log: () => undefined, providers: probe });
});
afterAll(async () => {
  await internal.close();
  await new Promise<void>((r) => upstream.close(() => r()));
});

const tok = (claims: Record<string, unknown> = {}, s = server) => s.sign({ sub: 'server', aud: 'model-gateway', typ: 'model-provider', ...claims } as never, 60);
const post = (body: unknown, t = tok()) => fetch(`${internal.url}/internal/providers`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify(body) });

describe('规格 054 /internal/providers', () => {
  it('REQ-MOD-002 发现模型：只返回模型 id；密钥只在请求头；Anthropic / DeepSeek 类型同样带 bearer', async () => {
    const r = await post({ tenantId: A, op: 'models', providerId: 'deepseek' });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { ok: boolean; models: string[] };
    expect(j).toMatchObject({ ok: true, code: 'ok', models: ['deepseek-chat', 'deepseek-reasoner'] });
    expect(seen.at(-1)).toMatchObject({ url: '/v1/models', headers: { authorization: 'Bearer sk-synthetic-a' } });
  });

  it('REQ-MOD-002 测试连接：常量请求，max_tokens 1，不含租户数据；提供商的错误正文不返回', async () => {
    const r = (await (await post({ tenantId: A, op: 'test', model: 'deepseek.deepseek-chat' })).json()) as Record<string, unknown>;
    expect(r).toMatchObject({ ok: true, code: 'ok' });
    expect(JSON.parse(seen.at(-1)!.body!)).toEqual({ model: 'deepseek-chat', messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false });
    // Tenant B's own key is wrong for this upstream: B gets auth-failed — never A's key, never the provider's body.
    const b = (await (await post({ tenantId: B, op: 'models', providerId: 'deepseek' })).json()) as Record<string, unknown>;
    expect(b).toMatchObject({ ok: false, code: 'auth-failed' });
    expect(JSON.stringify(b)).not.toContain('echo');
    expect(seen.at(-1)!.headers.authorization).toBe('Bearer sk-synthetic-b');
    // B has no catalog row of A's model.
    expect(await (await post({ tenantId: B, op: 'test', model: 'deepseek.deepseek-chat' })).json()).toMatchObject({ ok: false, code: 'not-found' });
  });

  it('2026-11-27 成员自己的提供商：只在 memberId 是所属成员时取地址与密钥；其他成员 not-found、不发请求', async () => {
    expect(await (await post({ tenantId: A, op: 'member-models', providerId: 'doc00001', memberId: DOCTOR })).json()).toMatchObject({ ok: true, models: ['deepseek-chat', 'deepseek-reasoner'] });
    expect(seen.at(-1)).toMatchObject({ url: '/v1/models', headers: { authorization: 'Bearer sk-synthetic-a' } });
    const before = seen.length;
    expect(await (await post({ tenantId: A, op: 'member-models', providerId: 'doc00001', memberId: NURSE })).json()).toMatchObject({ ok: false, code: 'not-found' });
    expect(await (await post({ tenantId: B, op: 'member-models', providerId: 'doc00001', memberId: DOCTOR })).json()).toMatchObject({ ok: false, code: 'not-found' });
    expect(seen.length).toBe(before);
    // Shapes: member-models needs memberId; a mp- test needs it; other ops refuse it.
    for (const body of [{ tenantId: A, op: 'member-models', providerId: 'doc00001' }, { tenantId: A, op: 'test', model: 'mp-doc00001.m' }, { tenantId: A, op: 'models', providerId: 'deepseek', memberId: DOCTOR }, { tenantId: A, op: 'backend-models', model: 'mp-doc00001.m' }, { tenantId: A, op: 'member-models', providerId: 'doc00001', memberId: 'x' }]) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
  });

  it('只接受 server 的 model-provider 令牌；参数形状不对 400', async () => {
    for (const t of [tok({ typ: 'doc-review' }), tok({ sub: 'data-plane', typ: 'review' }, dp), tok({ aud: 'other' })]) expect((await post({ tenantId: A, op: 'models', providerId: 'deepseek' }, t)).status).toBe(401);
    for (const body of [{ tenantId: A, op: 'models' }, { tenantId: 'x', op: 'models', providerId: 'deepseek' }, { tenantId: A, op: 'test', model: 'm', url: 'https://evil.test' }, { tenantId: A, op: 'models', providerId: 'deepseek', model: 'deepseek.deepseek-chat' }]) expect((await post(body)).status).toBe(400);
  });

  it('REQ-EGR-001 租户提供商只连公网地址（compose-dev 另允许私网与回环；链路本地与未指定从不）', async () => {
    expect(providerAddress('93.184.216.34', false)).toBe(true);
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.30.10.50', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fe80::1', '::ffff:10.0.0.1']) expect(providerAddress(ip, false)).toBe(false);
    expect(providerAddress('172.30.10.50', true)).toBe(true);
    expect(providerAddress('169.254.169.254', true)).toBe(false);
    // Security review L4: translation, benchmark, reserved and multicast ranges are never a provider address.
    for (const ip of ['64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '::7f00:1', '192.0.0.8', '198.18.0.1', '240.0.0.1', '224.0.0.1', 'ff02::1']) expect(providerAddress(ip, true), ip).toBe(false);
    await expect(providerAddresses('metadata.test', false, async () => [{ address: '169.254.169.254', family: 4 }])).rejects.toThrow(/refused/);
    await expect(providerAddresses('rebind.test', false, async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }])).rejects.toThrow(/refused/);
    // A real request to a private address under the production rule never connects.
    const p = providerProbe({ routes: { get: async () => undefined, provider: async () => ({ url: upstreamUrl, kind: 'openai-compatible', keyVersion: 1 }), memberProvider: async () => ({ memberId: DOCTOR, url: upstreamUrl, kind: 'openai-compatible', keyVersion: 1 }) }, keys: new ModelKeySource({ read: async () => 'sk-synthetic-a' }), platformKeys: new Map(), backends: {}, meta: new Map(), egressEnabled: true, dev: true, log: () => undefined });
    const before = seen.length;
    expect(await p.models(A, 'deepseek')).toMatchObject({ ok: false, code: 'address-refused' });
    expect(seen.length).toBe(before);
    // Deployment egress off: nothing is sent.
    const off = providerProbe({ routes: { get: async () => undefined, provider: async () => ({ url: upstreamUrl, kind: 'openai-compatible', keyVersion: 1 }), memberProvider: async () => ({ memberId: DOCTOR, url: upstreamUrl, kind: 'openai-compatible', keyVersion: 1 }) }, platformKeys: new Map(), backends: {}, meta: new Map(), egressEnabled: false, dev: true, log: () => undefined });
    expect(await off.models(A, 'deepseek')).toMatchObject({ ok: false, code: 'egress-off' });
  });

  it('http 地址只在 compose-dev 接受', async () => {
    const p = providerProbe({ routes: { get: async () => undefined, provider: async () => ({ url: upstreamUrl, kind: 'openai-compatible', keyVersion: 1 }), memberProvider: async () => ({ memberId: DOCTOR, url: upstreamUrl, kind: 'openai-compatible', keyVersion: 1 }) }, keys: new ModelKeySource({ read: async () => 'sk-synthetic-a' }), platformKeys: new Map(), backends: {}, meta: new Map(), egressEnabled: true, dev: false, log: () => undefined, request: async (): Promise<IncomingMessage> => Promise.reject(new Error('must not connect')) });
    expect(await p.models(A, 'deepseek')).toMatchObject({ ok: false, code: 'bad-url' });
  });
});

describe('规格 054 对话请求经租户提供商', () => {
  it('REQ-EGR-001 走提供商自己的地址与密钥、经出域检查；私网地址在生产规则下不连接', async () => {
    const { mintTestToken, testTokenKey } = await import('./token.ts');
    const { listenGateway, providerNetwork } = await import('../src/http.ts');
    const KEY = testTokenKey();
    const INSTANCE = 'g11111111-abcdef01-a1b2c3';
    const audits: string[] = [];
    const route: ModelRoute = { backend: 'tp-deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: `openbao:kv/guling/${A}/models/tp-deepseek`, provider: { url: upstreamUrl, kind: 'deepseek', keyVersion: 1 } };
    const svc = new ModelGatewayService({
      tokenKeys: KEY.keyFor,
      modelKeys: new ModelKeySource({ read: async (p) => keys.get(p) ?? Promise.reject(new Error('missing')) }),
      instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: A, egressAllowed: true } : undefined) },
      routes: { get: async (_t, n) => (n === 'deepseek.deepseek-chat' ? route : undefined), list: async () => ['deepseek.deepseek-chat'] },
      usage: { add: async () => undefined },
      audit: { record: (e) => void audits.push(e.type) },
      formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
      backends: new Map([['sim', { egress: false }]]),
      defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
      supervisor: testSupervisor(),
      devProviderUrls: true,
    });
    const gw = await listenGateway(svc, {}, 0, '127.0.0.1');
    const chat = (content: string) => fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mintTestToken(KEY, INSTANCE, ['deepseek.deepseek-chat'])}` }, body: JSON.stringify({ model: 'deepseek.deepseek-chat', messages: [{ role: 'user', content }] }) });
    try {
      // Production address rule (default): the loopback upstream is refused before any connection.
      const before = seen.length;
      expect((await chat('你好')).status).toBe(502);
      expect(seen.length).toBe(before);
      providerNetwork.allowPrivate = true;
      const ok = await chat('你好');
      expect(ok.status).toBe(200);
      expect(seen.at(-1)).toMatchObject({ url: '/v1/chat/completions', headers: { authorization: 'Bearer sk-synthetic-a' } });
      expect(audits).toContain('egress.allowed');
      // Identifiers never leave through a tenant provider.
      const denied = await chat('病历号 SYN12345678');
      expect(denied.status).toBe(403);
      expect(audits.at(-1)).toBe('egress.denied');
    } finally {
      providerNetwork.allowPrivate = false;
      await gw.close();
    }
  });
});
