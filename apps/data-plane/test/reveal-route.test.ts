// Spec 023 AC7 / AC9 (REQ-DP-004, NFR-SEC-002): the data plane's reveal route — token kind and claim binding (`act`,
// tenant, member, session or approval, `hs`), one-time jti, the token-tenant pre-check before body and service, the error
// mapping and `no-store` on every response; write-execution tokens and reveal tokens never cross. Stand-in service.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleListDigest, RevealError, RevealLimiter, type RevealResult, type ToolBusService } from '@guling/core';
import { loadOpenApi } from '@guling/contracts/openapi';
import { Ed25519TokenSigner, testSuite } from '@guling/crypto';
import { listenInternal } from '../src/internal.ts';
import type { Listening } from '../src/mcp.ts';

const server = Ed25519TokenSigner.generate('server');
const verifier = Ed25519TokenSigner.fromPem('server', undefined, server.exportPem().publicPem);
const T = '11111111-1111-4111-8111-111111111111';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const S = '55555555-5555-4555-8555-555555555555';
const A = '77777777-7777-4777-8777-777777777777';
const H1 = `h_${'a'.repeat(20)}`;
const H2 = `h_${'b'.repeat(20)}`;
const hash = testSuite().hash;

const calls: unknown[] = [];
const state = { error: undefined as RevealError | undefined, ready: true, executed: [] as string[] };
const ok: RevealResult = { results: [{ handle: H1, status: 'revealed', entityType: 'patient', value: 'SYN00000001' }], hideAfterSeconds: 120 };
const service = {
  inSession: async (i: unknown) => {
    calls.push(i);
    if (state.error) throw state.error;
    return ok;
  },
  forApproval: async (i: unknown) => {
    calls.push(i);
    if (state.error) throw state.error;
    return { results: [{ ...ok.results[0]!, param: 'patient' }], hideAfterSeconds: 120 };
  },
};
const bus = { executeWrite: async (_t: string, id: string) => (state.executed.push(id), { status: 'executed', text: 'ok' }) } as unknown as ToolBusService;
const prechecked: string[] = [];
const limiter = new RevealLimiter({ store: { record: async () => undefined, snapshot: async () => [], purge: async () => 0 }, maxPrecheckBuckets: 2 });
let l: Listening;
beforeAll(async () => {
  l = await listenInternal({ bus, verifier, reveal: { service, limiter: { precheck: (t) => (prechecked.push(t), limiter.precheck(t)) }, hash, ready: () => state.ready } }, 0, '127.0.0.1');
});
afterAll(async () => l.close());

const operation = loadOpenApi('data-plane-internal').paths['/internal/v1/handles/reveal']!.post!;
const sessionBody = (handles = [H2, H1]) => ({ tenantId: T, memberId: M, sessionId: S, handles });
const todoBody = () => ({ tenantId: T, memberId: M, approvalId: A });
const tok = (over: Record<string, unknown> = {}) => server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), act: 'handle-reveal', tenantId: T, memberId: M, ...over }, 60);
const sessionTok = (over: Record<string, unknown> = {}, handles = [H1, H2]) => tok({ sessionId: S, hs: handleListDigest(hash, handles), ...over });
async function post(token: string, body: unknown, raw?: string): Promise<Response> {
  const res = await fetch(`${l.url}/internal/v1/handles/reveal`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) });
  expect(Object.keys(operation.responses)).toContain(String(res.status));
  expect(res.headers.get('cache-control')).toBe('no-store');
  if (res.status !== 200) expect(JSON.stringify(await res.clone().json())).not.toMatch(/h_[a-z2-7]{20}|SYN/);
  return res;
}

describe('REQ-DP-004 显示内部接口（规格 023 AC7）', () => {
  it('REQ-DP-004 显示接口按 data-plane-internal.yaml 比对、act 与声明绑定、重放 401', async () => {
    const t = sessionTok();
    const r = await post(t, sessionBody());
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(ok);
    expect(calls.at(-1)).toEqual({ tenantId: T, memberId: M, sessionId: S, handles: [H2, H1] });
    expect((await post(t, sessionBody())).status).toBe(401); // replay
    const todo = await post(tok({ approvalId: A }), todoBody());
    expect(todo.status).toBe(200);
    expect(((await todo.json()) as RevealResult).results[0]!.param).toBe('patient');
    // Claims and body item by item.
    expect((await post(sessionTok({ memberId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }), sessionBody())).status).toBe(401);
    expect((await post(sessionTok({ sessionId: A }), sessionBody())).status).toBe(401);
    expect((await post(sessionTok({ tenantId: '22222222-2222-4222-8222-222222222222' }), sessionBody())).status).toBe(401);
    expect((await post(tok({ approvalId: S }), todoBody())).status).toBe(401);
    expect((await post(sessionTok({ act: undefined }), sessionBody())).status).toBe(401);
    expect((await post(sessionTok({ act: 'other' }), sessionBody())).status).toBe(401);
    // Body shape: unknown keys, both branches at once, bad handles, too large.
    expect((await post(sessionTok(), { ...sessionBody(), extra: 1 })).status).toBe(400);
    expect((await post(sessionTok(), { ...sessionBody(), approvalId: A })).status).toBe(400);
    expect((await post(sessionTok(), sessionBody(['h_bad']))).status).toBe(400);
    expect((await post(sessionTok(), undefined, 'x'.repeat(3000))).status).toBe(400);
  });

  it('NFR-SEC-002 写执行令牌不能用于显示、显示令牌不能用于写执行、hs 与句柄列表不符 401、待办令牌带 hs 401', async () => {
    const write = server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), approvalId: A, tenantId: T }, 60);
    expect((await post(write, todoBody())).status).toBe(401);
    const revealTodo = tok({ approvalId: A });
    const exec = await fetch(`${l.url}/internal/v1/writes/${A}/execute`, { method: 'POST', headers: { authorization: `Bearer ${revealTodo}`, 'content-type': 'application/json' }, body: JSON.stringify({ tenantId: T }) });
    expect(exec.status).toBe(401);
    expect(state.executed).toEqual([]);
    expect((await post(sessionTok({}, [H1]), sessionBody())).status).toBe(401); // hs over another list
    expect((await post(sessionTok({ hs: undefined }), sessionBody())).status).toBe(401);
    expect((await post(tok({ approvalId: A, hs: handleListDigest(hash, [H1]) }), todoBody())).status).toBe(401);
    // hs is order-independent (sorted on both sides).
    expect((await post(sessionTok({}, [H2, H1]), sessionBody([H1, H2]))).status).toBe(200);
  });

  it('REQ-DP-004 error codes map to statuses; rate limits carry Retry-After; not ready → 503', async () => {
    const cases: [RevealError, number, string][] = [
      [new RevealError('not-found'), 404, 'not-found'],
      [new RevealError('reveal-purpose'), 403, 'reveal-purpose'],
      [new RevealError('reveal-forbidden'), 403, 'reveal-forbidden'],
      [new RevealError('approval-not-pending'), 409, 'approval-not-pending'],
      [new RevealError('rate-limited', 7), 429, 'reveal-rate-limited'],
      [new RevealError('unavailable'), 503, 'unavailable'],
    ];
    for (const [error, status, code] of cases) {
      state.error = error;
      const r = await post(sessionTok(), sessionBody());
      expect(r.status).toBe(status);
      expect(((await r.json()) as { code: string }).code).toBe(code);
      if (status === 429) expect(r.headers.get('retry-after')).toBe('7');
    }
    state.error = undefined;
    state.ready = false;
    expect((await post(sessionTok(), sessionBody())).status).toBe(503);
    state.ready = true;
  });

  it('REQ-DP-004 租户预检限流：超限 429 且不调用上下文端口、不查数据库、不写审计，桶满拒绝新键', async () => {
    const before = calls.length;
    // The bucket map holds 2 tenants (one already used): a third tenant is refused before its body is even read.
    const other = '22222222-2222-4222-8222-222222222222';
    const third = '33333333-3333-4333-8333-333333333333';
    expect((await post(sessionTok({ tenantId: other }), { ...sessionBody(), tenantId: other })).status).toBe(200);
    const r = await post(sessionTok({ tenantId: third }), undefined, 'not json');
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('60');
    expect(calls.length).toBe(before + 1);
    expect(prechecked.at(-1)).toBe(third);
  });
});

describe('NFR-SEC-002 显示令牌有效期（规格 023 安全审查 L5）', () => {
  it('NFR-SEC-002 显示令牌有效期超过 60 秒即 401', async () => {
    const long = server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), act: 'handle-reveal', tenantId: T, memberId: M, sessionId: S, hs: handleListDigest(hash, [H1, H2]) }, 61);
    expect((await post(long, sessionBody())).status).toBe(401);
    const sixty = server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), act: 'handle-reveal', tenantId: T, memberId: M, sessionId: S, hs: handleListDigest(hash, [H1, H2]) }, 60);
    expect((await post(sixty, sessionBody())).status).toBe(200);
  });
});
