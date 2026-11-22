import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, type ToolBusService } from '@guling/core';
import { loadOpenApi } from '@guling/contracts/openapi';
import { Ed25519TokenSigner } from '@guling/crypto';
import { OneTimeIds, listenInternal } from '../src/internal.ts';
import type { Listening } from '../src/mcp.ts';

const server = Ed25519TokenSigner.generate('server');
const verifier = Ed25519TokenSigner.fromPem('server', undefined, server.exportPem().publicPem);
const executed: string[] = [];
const bus = {
  executeWrite: async (_t: string, id: string) => {
    if (executed.includes(id)) throw new DomainError('conflict', '该待办不可执行');
    executed.push(id);
    return { status: 'executed', text: 'ok' };
  },
} as unknown as ToolBusService;
let l: Listening;
beforeAll(async () => {
  l = await listenInternal({ bus, verifier }, 0, '127.0.0.1');
});
afterAll(async () => l.close());

const T = '11111111-1111-4111-8111-111111111111';
const token = (approvalId: string, over: Record<string, unknown> = {}) => server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), approvalId, tenantId: T, ...over }, 60);
// Every response is checked against docs/04-api/openapi/data-plane-internal.yaml (the listener validates by hand).
const operation = loadOpenApi('data-plane-internal').paths['/internal/v1/writes/{approvalId}/execute']!.post!;
const seenStatuses = new Set<number>();
async function conforming(res: Response): Promise<Response> {
  seenStatuses.add(res.status);
  expect(Object.keys(operation.responses)).toContain(String(res.status));
  const body = (await res.clone().json()) as Record<string, unknown>;
  if (res.status === 200) {
    expect(Object.keys(body).toSorted()).toEqual(['status', 'text']);
    expect(['executed', 'failed', 'unknown']).toContain(body.status);
    expect(String(body.text).length).toBeLessThanOrEqual(2000);
  } else {
    expect(typeof body.code).toBe('string');
    expect(typeof body.message).toBe('string');
  }
  return res;
}
const execute = async (id: string, t: string, body: unknown = { tenantId: T }) =>
  conforming(await fetch(`${l.url}/internal/v1/writes/${id}/execute`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));

describe('REQ-DP-002 写执行内部接口（规格 010 AC4/AC6）', () => {
  it('executes once with a valid internal token; a second execution is 409', async () => {
    const id = crypto.randomUUID();
    const r = await execute(id, token(id));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 'executed', text: 'ok' });
    expect((await execute(id, token(id))).status).toBe(409);
  });

  it('refuses replayed, redirected, wrong-type, wrong-subject and foreign tokens', async () => {
    const id = crypto.randomUUID();
    const once = token(id);
    expect((await execute(id, once)).status).toBe(200);
    expect((await execute(id, once)).status).toBe(401); // replay: refused before the claim
    const other = crypto.randomUUID();
    expect((await execute(other, token(id))).status).toBe(401); // bound to another to-do
    expect((await execute(other, token(other, { tenantId: '22222222-2222-4222-8222-222222222222' }))).status).toBe(400); // another tenant
    expect((await execute(other, token(other, { typ: 'connector' }))).status).toBe(401);
    expect((await execute(other, token(other, { sub: 'data-plane' }))).status).toBe(401);
    expect((await execute(other, Ed25519TokenSigner.generate('server').sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), approvalId: other, tenantId: T }, 60))).status).toBe(401);
    expect(executed).not.toContain(other);
  });

  it('NFR-SEC-002 refuses an expired internal token (server → data plane) over HTTP with 401 and executes nothing', async () => {
    const id = crypto.randomUUID();
    // Signed by the genuine server key, otherwise valid, but its exp lies 60 s in the past.
    const issuedAt = Math.floor(Date.now() / 1000) - 120;
    const expired = server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), approvalId: id, tenantId: T }, 60, issuedAt);
    const res = await execute(id, expired);
    expect(res.status).toBe(401);
    expect(executed).not.toContain(id);
    // Positive control: the same claims with a fresh lifetime are accepted.
    expect((await execute(id, token(id))).status).toBe(200);
    expect(executed).toContain(id);
  });

  it('validates the body; health needs no token', async () => {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    expect((await execute(a, token(a), { tenantId: 'x' })).status).toBe(400);
    expect((await execute(b, token(b), { tenantId: T, extra: 1 })).status).toBe(400);
    expect((await fetch(`${l.url}/healthz`)).status).toBe(200);
  });

  it('the request schema in the document matches what the listener accepts; every status seen is documented', () => {
    const schema = operation.requestBody!.content['application/json']!.schema as { additionalProperties: boolean; required: string[] };
    expect(schema).toMatchObject({ additionalProperties: false, required: ['tenantId'] });
    expect([...seenStatuses].toSorted()).toEqual([200, 400, 401, 409]);
  });

  it('one-time ids expire with the token lifetime', () => {
    const ids = new OneTimeIds(1000);
    expect(ids.use('a'.repeat(20), 0)).toBe(true);
    expect(ids.use('a'.repeat(20), 500)).toBe(false);
    expect(ids.use('a'.repeat(20), 2000)).toBe(true);
    expect(ids.use(undefined)).toBe(false);
  });
});

describe('REQ-DP-002 封装接口令牌 claim 与状态码（按 data-plane-internal.yaml 比对）', () => {
  const X = '00000000-0000-4000-8000-0000000000e1';
  const seals: string[] = [];
  const drops: string[] = [];
  let e: Listening;
  beforeAll(async () => {
    e = await listenInternal({
      bus,
      verifier,
      executors: {
        seal: { seal: async (_t, id, text) => (seals.push(text), id === X ? { status: 'sealed', mode: 'A', text: 'ok', replaced: 0, truncated: false } : { status: 'refused', reason: 'not-found' }) },
        ledger: { drop: (_t, id) => void drops.push(id) },
      },
    }, 0, '127.0.0.1');
  });
  afterAll(async () => e.close());
  const tok = (over: Record<string, unknown> = {}) => server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), executorId: X, tenantId: T, ...over }, 60);
  const docs = loadOpenApi('data-plane-internal').paths;
  const seal = (t: string, body: unknown, id = X) => fetch(`${e.url}/internal/v1/executors/${id}/seal`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('REQ-DP-002 封装接口令牌 claim 与状态码（按 data-plane-internal.yaml 比对）', async () => {
    const ok = await seal(tok(), { tenantId: T, text: 'hello' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ status: 'sealed', mode: 'A', text: 'ok', replaced: 0, truncated: false });
    // Another executor in the claim, an act token, a replayed jti, another tenant: 401.
    expect((await seal(tok({ executorId: '00000000-0000-4000-8000-0000000000e2' }), { tenantId: T, text: 'x' })).status).toBe(401);
    expect((await seal(tok({ act: 'handle-reveal' }), { tenantId: T, text: 'x' })).status).toBe(401);
    const once = tok();
    expect((await seal(once, { tenantId: T, text: 'x' })).status).toBe(200);
    expect((await seal(once, { tenantId: T, text: 'x' })).status).toBe(401);
    expect((await seal(tok({ tenantId: '22222222-2222-4222-8222-222222222222' }), { tenantId: T, text: 'x' })).status).toBe(401);
    expect((await seal(tok(), { tenantId: T, text: 'x', extra: 1 })).status).toBe(400);
    expect((await seal(tok(), { tenantId: T, text: 'x'.repeat(65537) })).status).toBe(400);
    const other = '00000000-0000-4000-8000-0000000000e3';
    const missing = await seal(tok({ executorId: other }), { tenantId: T, text: 'x' }, other);
    expect(missing.status).toBe(409);
    expect(await missing.json()).toEqual({ status: 'refused', reason: 'not-found' });
    const del = await fetch(`${e.url}/internal/v1/executors/${X}/ledger`, { method: 'DELETE', headers: { authorization: `Bearer ${tok()}`, 'content-type': 'application/json' }, body: JSON.stringify({ tenantId: T }) });
    expect(del.status).toBe(204);
    expect(drops).toEqual([X]);
    for (const s of ['200', '400', '401', '409']) expect(Object.keys(docs['/internal/v1/executors/{executorId}/seal']!.post!.responses)).toContain(s);
    expect(Object.keys(docs['/internal/v1/executors/{executorId}/ledger']!.delete!.responses)).toContain('204');
  });
});
