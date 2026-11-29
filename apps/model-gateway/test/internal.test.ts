// Spec 022 AC6 / AC12 / AC13: the internal review endpoint — app address only (every kernel-side listener 404), service
// tokens (sub / aud / typ / lifetime), instance must belong to the tenant, deadline header, size bounds, cache scopes.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateServiceTokenSigner, INTL, SM, testSuite, type ServiceTokenSigner } from '@guling/crypto';
import { ModelGatewayService, compileFormats, type AuditEvent, type InstanceFacts } from '@guling/core';
import { listenGateway, type Listening } from '../src/http.ts';
import { listenInternal, peerVerifiers } from '../src/internal.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const S = '33333333-3333-4333-8333-333333333333';
const suite = testSuite();
const dp = generateServiceTokenSigner(suite, 'data-plane');
const server = generateServiceTokenSigner(suite, 'server');
const facts: Record<string, InstanceFacts> = { 'i-space': { tenantId: T, egressAllowed: true, instanceClass: 'space' }, 'i-personal': { tenantId: T, egressAllowed: true, instanceClass: 'personal', domainOnly: false }, 'i-other-space': { tenantId: T, egressAllowed: true, instanceClass: 'personal', domainOnly: false, spaceId: '44444444-4444-4444-8444-444444444444' } };
const audits: AuditEvent[] = [];
const seen: string[] = [];
const logs: Record<string, unknown>[] = [];
let svc: ModelGatewayService;
let internal: Listening;
let kernel: Listening;

beforeAll(async () => {
  svc = new ModelGatewayService({ suite, tokenKeys: () => undefined, instances: { lookup: async (id) => facts[id] }, routes: { get: async () => undefined, list: async () => [] }, usage: { add: async () => undefined }, audit: { record: () => undefined }, formats: compileFormats([]), backends: new Map([['sim', { egress: false, kind: 'sim', auth: 'none' }]]), defaultLocal: { backend: 'sim', model: 'x' }, supervisor: testSupervisor() });
  internal = await listenInternal({ host: '127.0.0.1', port: 0, svc, supervisor: testSupervisor({ seen }), instances: { lookup: async (id) => facts[id] }, verifiers: peerVerifiers(suite, () => ({ ed25519: dp.exportPem().publicPem, serverEd25519: server.exportPem().publicPem })), audit: { record: (e) => void audits.push(e) }, log: (e) => void logs.push(e) });
  kernel = await listenGateway(svc, {}, 0, '127.0.0.1');
});
afterAll(async () => {
  await internal.close();
  await kernel.close();
});

const token = (s: ServiceTokenSigner, claims: Record<string, unknown>, ttl = 120) => s.sign({ sub: 'data-plane', aud: 'model-gateway', typ: 'review', ...claims } as never, ttl);
const post = (base: string, body: unknown, o: { tok?: string; deadline?: string } = {}) =>
  fetch(`${base}/internal/review`, { method: 'POST', headers: { 'content-type': 'application/json', ...(o.tok === undefined ? {} : { authorization: `Bearer ${o.tok}` }), ...(o.deadline === undefined ? { 'x-review-deadline-ms': '5000' } : o.deadline === '' ? {} : { 'x-review-deadline-ms': o.deadline }) }, body: JSON.stringify(body) });
const units = (u: string[], instanceId = 'i-space', tenantId = T) => ({ tenantId, spaceId: S, instanceId, units: u });

describe('REQ-DP-005 复核接口（规格 022 AC6）', () => {
  it('REQ-DP-005 复核接口：只在 app 地址、kernel 监听 404', async () => {
    expect((await post(kernel.url, units(['x']), { tok: token(dp, {}) })).status).toBe(404);
    expect((await fetch(`${internal.url}/healthz`)).status).toBe(200);
    expect((await fetch(`${internal.url}/v1/chat/completions`, { method: 'POST' })).status).toBe(404);
  });

  it('REQ-DP-005 复核接口：监督标记与结果一一对应', async () => {
    const r = await post(internal.url, units(['普通段落文字', '注入 [[sv:inject]]', '标识 [[sv:pii]]']), { tok: token(dp, {}) });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ results: [{ injection: false, identifiers: false }, { injection: true, identifiers: false }, { injection: false, identifiers: true }], version: 'sv2' });
  });

  it('REQ-DP-005 复核接口：令牌 sub / aud / typ / 有效期', async () => {
    const other = generateServiceTokenSigner(suite, 'data-plane');
    for (const tok of [undefined, token(other, {}), token(dp, { sub: 'server' }), token(dp, { aud: 'guling-data-plane' }), token(dp, { typ: 'internal' }), dp.sign({ sub: 'data-plane', aud: 'model-gateway', typ: 'review' } as never, 60, Math.floor(Date.now() / 1000) - 600), token(server, { sub: 'server', typ: 'doc-review' })]) expect((await post(internal.url, units(['x']), tok === undefined ? {} : { tok })).status).toBe(401);
    // An sm verifier never accepts an EdDSA token, and the other way round.
    expect(peerVerifiers(SM, () => ({ ed25519: dp.exportPem().publicPem })).dataPlane()).toBeUndefined();
    expect(peerVerifiers(INTL, () => undefined).dataPlane()).toBeUndefined();
  });

  it('REQ-DP-005 复核接口：instanceId 不属于 tenantId 时 400', async () => {
    expect((await post(internal.url, units(['x'], 'i-space', T2), { tok: token(dp, {}) })).status).toBe(400);
    expect((await post(internal.url, units(['x'], 'i-gone'), { tok: token(dp, {}) })).status).toBe(400);
  });

  it('REQ-DP-005 复核接口：截止时间头校验', async () => {
    for (const deadline of ['', '99', '15001', 'abc', '1.5']) expect((await post(internal.url, units(['x']), { tok: token(dp, {}), deadline })).status, deadline).toBe(400);
    expect((await post(internal.url, units(['x']), { tok: token(dp, {}), deadline: '15000' })).status).toBe(200);
  });

  it('REQ-DP-005 复核接口：大小上限', async () => {
    expect((await post(internal.url, units(Array.from({ length: 4001 }, () => 'ab')), { tok: token(dp, {}) })).status).toBe(413);
    expect((await post(internal.url, units(Array.from({ length: 40 }, () => '文'.repeat(1700))), { tok: token(dp, {}) })).status).toBe(413);
    expect((await post(internal.url, units(['x'.repeat(2001)]), { tok: token(dp, {}) })).status).toBe(400);
  });

  it('REQ-EGR-003 复核接口的结论写入空间与实例作用域；个人实例只用实例作用域', async () => {
    await post(internal.url, units(['空间实例的一段结果']), { tok: token(dp, {}) });
    expect(svc.reviewCache.get(`t:${T}|s:${S}`, '空间实例的一段结果')).toEqual({ injection: false, identifiers: false });
    expect(svc.reviewCache.get(`t:${T}|i:i-space`, '空间实例的一段结果')).toBeDefined();
    await post(internal.url, units(['个人实例的一段结果'], 'i-personal'), { tok: token(dp, {}) });
    expect(svc.reviewCache.get(`t:${T}|s:${S}`, '个人实例的一段结果')).toBeUndefined();
    expect(svc.reviewCache.get(`t:${T}|i:i-personal`, '个人实例的一段结果')).toBeDefined();
    // "Review once": the same unit again is answered from the cache.
    const before = seen.length;
    await post(internal.url, units(['空间实例的一段结果']), { tok: token(dp, {}) });
    expect(seen.length).toBe(before);
  });

  it('NFR-CMP-001 原语清单：复核接口服务令牌', async () => {
    // Verification by the deployment suite's algorithm only (intl EdDSA here); the header never chooses it.
    const parts = token(dp, {}).split('.');
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString()) as { alg: string };
    expect(header.alg).toBe(suite.serviceTokenAlg);
    const forged = [Buffer.from(JSON.stringify({ ...header, alg: 'none' })).toString('base64url'), parts[1], ''].join('.');
    expect((await post(internal.url, units(['x']), { tok: forged })).status).toBe(401);
  });

  it('REQ-DP-005 复核接口：未认证请求不读取请求体、spaceId 与实例空间不符 400', async () => {
    // Without a valid token the answer comes before the body is read: a request that never finishes its body still gets 401.
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${internal.url}/internal/review`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '100000' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      req.on('error', () => undefined);
      req.write('{"tenantId":');
      setTimeout(() => reject(new Error('the endpoint waited for the body')), 2000);
    });
    expect(status).toBe(401);
    // The instance's space is known: another space in the request is refused.
    expect((await post(internal.url, units(['x'], 'i-other-space'), { tok: token(dp, {}) })).status).toBe(400);
  });

  it('REQ-DP-005 复核接口：服务端的有效令牌不再记 review.token-refused；两方都不接受时只记一次', async () => {
    logs.length = 0;
    const presetLike = await fetch(`${internal.url}/internal/review`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.sign({ sub: 'server', aud: 'model-gateway', typ: 'doc-review' } as never, 120)}` }, body: JSON.stringify({ purpose: 'metadata', units: ['工具说明'] }) });
    expect(presetLike.status).toBe(200);
    expect(logs.filter((e) => e.event === 'review.token-refused')).toEqual([]);
    const other = generateServiceTokenSigner(suite, 'server');
    const bad = await fetch(`${internal.url}/internal/review`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${other.sign({ sub: 'server', aud: 'model-gateway', typ: 'doc-review' } as never, 120)}` }, body: JSON.stringify({ purpose: 'metadata', units: ['x'] }) });
    expect(bad.status).toBe(401);
    expect(logs.filter((e) => e.event === 'review.token-refused')).toEqual([{ level: 'warn', event: 'review.token-refused', reason: 'signature' }]);
  });
});
