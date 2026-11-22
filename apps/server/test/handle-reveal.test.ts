// Spec 023 AC7 / AC10 (REQ-DP-004, NFR-PRIV-001): the server's reveal forwarding — `hs` over the sorted handle list, the
// closed status set, fixed error texts, Retry-After, no-store and pragma, request validation by internal.yaml, and no
// request or response body in the logs. A fake data plane on a loopback port. Synthetic data only.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleListDigest } from '@guling/core';
import { Ed25519TokenSigner, testSuite } from '@guling/crypto';
import { buildApp } from '../src/app.ts';
import { DataPlaneRevealClient, type RevealClient } from '../src/handle-reveal.ts';
import { stubDeps } from './stubs.ts';

const H1 = `h_${'a'.repeat(20)}`;
const H2 = `h_${'b'.repeat(20)}`;
const T = '00000000-0000-4000-8000-0000000000aa';
const M = '00000000-0000-4000-8000-000000000001';
const S = '55555555-5555-4555-8555-555555555555';
const A = '77777777-7777-4777-8777-777777777777';
const signer = Ed25519TokenSigner.generate('server');
const verifier = Ed25519TokenSigner.fromPem('server', undefined, signer.exportPem().publicPem);
const hash = testSuite().hash;

const seen: { claims: Record<string, unknown>; body: unknown }[] = [];
const next = { status: 200, body: { results: [{ handle: H1, status: 'revealed', entityType: 'patient', value: 'SYN00000001' }], hideAfterSeconds: 120 } as unknown, headers: {} as Record<string, string> };
let dp: Server;
let url: string;
beforeAll(async () => {
  dp = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const claims = verifier.verify(String(req.headers.authorization).slice(7), { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' }) as Record<string, unknown>;
      seen.push({ claims, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(next.status, { 'content-type': 'application/json', ...next.headers }).end(JSON.stringify(next.body));
    });
  });
  await new Promise<void>((r) => dp.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(dp.address() as AddressInfo).port}`;
});
afterAll(async () => new Promise<void>((r) => dp.close(() => r())));

async function appWith(reveal: RevealClient, logStream?: Writable) {
  const deps = stubDeps();
  const login = { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' };
  const app = await buildApp({ ...deps, reveal, sessions: { get: async () => ({ id: S }) } as never }, { cookieSecure: false, ...(logStream ? { logLevel: 'trace', logStream } : {}) });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: login });
  const cookie = `guling_session=${res.cookies.find((c) => c.name === 'guling_session')!.value}`;
  return { app, cookie };
}

describe('REQ-DP-004 server 转发（规格 023 AC7）', () => {
  it('REQ-DP-004 server 转发：hs 按排序后的句柄计算、状态码白名单、no-store 与 pragma、Retry-After 透传、超过 20 个 400', async () => {
    const client = new DataPlaneRevealClient(url, signer, hash);
    const r = await client.session(T, M, S, [H2, H1]);
    expect(r.status).toBe(200);
    expect(seen.at(-1)!.claims).toMatchObject({ act: 'handle-reveal', tenantId: T, memberId: M, sessionId: S, hs: handleListDigest(hash, [H1, H2]) });
    expect(seen.at(-1)!.claims).not.toHaveProperty('approvalId');
    expect(seen.at(-1)!.body).toEqual({ tenantId: T, memberId: M, sessionId: S, handles: [H2, H1] });
    await client.approval(T, M, A);
    expect(seen.at(-1)!.claims).toMatchObject({ act: 'handle-reveal', approvalId: A });
    expect(seen.at(-1)!.claims).not.toHaveProperty('hs');
    expect(seen.at(-1)!.body).toEqual({ tenantId: T, memberId: M, approvalId: A });

    // Closed status set; error bodies get fixed texts (the data plane's text is not passed through).
    next.status = 500;
    next.body = { code: 'x', message: `内部 ${H1}` };
    expect(await client.session(T, M, S, [H1])).toMatchObject({ status: 503, body: { code: 'unavailable' } });
    next.status = 403;
    next.body = { code: 'reveal-purpose', message: `含 ${H1}` };
    expect(await client.session(T, M, S, [H1])).toEqual({ status: 403, body: { code: 'reveal-purpose', message: '该用途不显示真实标识' } });
    next.status = 429;
    next.body = { code: 'reveal-rate-limited', message: 'x' };
    next.headers = { 'retry-after': '9' };
    expect(await client.session(T, M, S, [H1])).toMatchObject({ status: 429, retryAfter: '9' });
    next.headers = {};
    expect(await new DataPlaneRevealClient('http://127.0.0.1:1', signer, hash, 500).session(T, M, S, [H1])).toMatchObject({ status: 503 });

    // Through the routes: headers, validation by internal.yaml (more than 20 handles → 400 before forwarding).
    next.status = 200;
    next.body = { results: [{ handle: H1, status: 'revealed', entityType: 'patient', value: 'SYN00000001' }], hideAfterSeconds: 120 };
    const { app, cookie } = await appWith(client);
    const ok = await app.inject({ method: 'POST', url: `/api/sessions/${S}/handle-reveals`, headers: { cookie }, payload: { handles: [H1] } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers.pragma).toBe('no-cache');
    expect(ok.json()).toEqual(next.body);
    const n = seen.length;
    const many = Array.from({ length: 21 }, (_, i) => `h_${'abcdefghijklmnopqrstu'[i]!.repeat(20)}`);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${S}/handle-reveals`, headers: { cookie }, payload: { handles: many } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${S}/handle-reveals`, headers: { cookie }, payload: { handles: ['h_bad'] } })).statusCode).toBe(400);
    expect(seen.length).toBe(n);
    next.status = 429;
    next.headers = { 'retry-after': '4' };
    next.body = { code: 'reveal-rate-limited', message: 'x' };
    const limited = await app.inject({ method: 'POST', url: `/api/approvals/${A}/handle-reveals`, headers: { cookie } });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('4');
    expect(limited.headers['cache-control']).toBe('no-store');
    expect(limited.headers.pragma).toBe('no-cache');
    next.headers = {};
    expect((await app.inject({ method: 'POST', url: `/api/approvals/${A}/handle-reveals`, payload: {} })).statusCode).toBe(401);
    await app.close();
    next.status = 200;
  });
});

describe('NFR-PRIV-001 显示路由不记录（规格 023 AC10）', () => {
  it('NFR-PRIV-001 显示路由的请求体与响应体不进日志', async () => {
    next.status = 200;
    next.body = { results: [{ handle: H1, status: 'revealed', entityType: 'patient', value: 'SYN00000001' }], hideAfterSeconds: 120 };
    const lines: string[] = [];
    const stream = new Writable({ write: (chunk, _e, cb) => (lines.push(chunk.toString()), cb()) });
    const { app, cookie } = await appWith(new DataPlaneRevealClient(url, signer, hash), stream);
    const r = await app.inject({ method: 'POST', url: `/api/sessions/${S}/handle-reveals`, headers: { cookie }, payload: { handles: [H1] } });
    expect(r.statusCode).toBe(200);
    await app.close();
    const log = lines.join('');
    expect(log.length).toBeGreaterThan(0);
    expect(log).not.toContain('SYN00000001');
    expect(log).not.toContain(H1);
  });
});
