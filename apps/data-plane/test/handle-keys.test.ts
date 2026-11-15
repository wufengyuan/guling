// Spec 020 AC3 (REQ-OPS-004): POST /internal/v1/tenants/{tenantId}/handle-keys — the server asks the data plane to create
// the tenant's handle DEK version 1 (only the data plane can; H1). Idempotent 201 / 200, 503 crypto-unavailable, token
// bound to the tenant and used once. Responses are checked against data-plane-internal.yaml.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cryptoUnavailable, DomainError, type ToolBusService } from '@guling/core';
import { loadOpenApi } from '@guling/contracts/openapi';
import { Ed25519TokenSigner } from '@guling/crypto';
import { listenInternal } from '../src/internal.ts';
import type { Listening } from '../src/mcp.ts';

const server = Ed25519TokenSigner.generate('server');
const verifier = Ed25519TokenSigner.fromPem('server', undefined, server.exportPem().publicPem);
const T = '11111111-1111-4111-8111-111111111111';
const created = new Set<string>();
let fail: 'none' | 'unavailable' | 'disabled' = 'none';
const handleKeys = {
  ensureCurrent: async (tenantId: string) => {
    if (fail === 'unavailable') throw cryptoUnavailable(new Error('403'));
    if (fail === 'disabled') throw new DomainError('forbidden', '租户已停用');
    const first = !created.has(tenantId);
    created.add(tenantId);
    return { version: 1, created: first };
  },
};
let l: Listening;
const logs: Record<string, unknown>[] = [];
beforeAll(async () => {
  l = await listenInternal({ bus: {} as ToolBusService, verifier, handleKeys, log: (e) => logs.push(e) }, 0, '127.0.0.1');
});
afterAll(async () => l.close());

const operation = loadOpenApi('data-plane-internal').paths['/internal/v1/tenants/{tenantId}/handle-keys']!.post!;
const token = (over: Record<string, unknown> = {}) => server.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), tenantId: T, ...over }, 60);
async function call(tenantId: string, t: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${l.url}/internal/v1/tenants/${tenantId}/handle-keys`, { method: 'POST', headers: { authorization: `Bearer ${t}` } });
  expect(Object.keys(operation.responses)).toContain(String(res.status));
  const body = (await res.json()) as Record<string, unknown>;
  if (res.status === 200 || res.status === 201) expect(Object.keys(body)).toEqual(['version']);
  else expect(typeof body.code).toBe('string');
  return { status: res.status, body };
}

describe('REQ-OPS-004 句柄 DEK 内部接口（规格 020 AC3）', () => {
  it('201 when created, 200 when a current version already exists', async () => {
    expect(await call(T, token())).toEqual({ status: 201, body: { version: 1 } });
    expect(await call(T, token())).toEqual({ status: 200, body: { version: 1 } });
  });

  it('a token for another tenant, a write-execution token, a replay or a wrong subject: 401 (alerted)', async () => {
    const other = '22222222-2222-4222-8222-222222222222';
    expect((await call(other, token())).status).toBe(401);
    expect((await call(T, token({ approvalId: crypto.randomUUID() }))).status).toBe(401);
    const once = token();
    expect((await call(T, once)).status).toBe(200);
    expect((await call(T, once)).status).toBe(401);
    expect((await call(T, token({ sub: 'guling-gateway' }))).status).toBe(401);
    expect(logs.filter((e) => e.event === 'internal.token-rejected').length).toBeGreaterThanOrEqual(4);
  });

  it('Transit unavailable: 503 crypto-unavailable (the server only alerts; maintenance creates it later); disabled tenant: 404', async () => {
    fail = 'unavailable';
    expect(await call('33333333-3333-4333-8333-333333333333', token({ tenantId: '33333333-3333-4333-8333-333333333333' }))).toEqual({ status: 503, body: { code: 'crypto-unavailable', message: '加密服务暂不可用，请稍后重试' } });
    fail = 'disabled';
    expect((await call(T, token())).status).toBe(404);
    fail = 'none';
  });
});
