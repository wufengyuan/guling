// Independent security review I3 (spec 038): the plugin bundle upload route accepts a maximal bundle (1 MiB of source
// plus JSON escaping and the envelope, ≤ 1.5 MiB) while every other route keeps the app's 1,000,000-byte limit.
import Fastify from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { PLUGIN_DRAFT_BODY_LIMIT } from '../src/app.ts';
import { registerOpenApi, type Handler } from '../src/openapi-routes.ts';

const app = Fastify({ bodyLimit: 1_000_000, ajv: { customOptions: { removeAdditional: false } } });
// Reaching the handler is all that matters here (no response schema for 299).
const handlers = new Proxy({} as Record<string, Handler>, { get: () => async (_req: unknown, reply: { code(n: number): { send(b: string): unknown } }) => reply.code(299).send('') }) as Record<string, Handler>;
// As in buildApp: errors carry a traceId (the documented error schema requires it).
app.setErrorHandler((error: { statusCode?: number }, request, reply) => reply.status(error.statusCode ?? 500).send({ code: 'error', message: 'error', traceId: request.id }));
registerOpenApi(app, loadOpenApi('internal'), handlers, async () => undefined, { putPluginDraft: { bodyLimit: PLUGIN_DRAFT_BODY_LIMIT } });
afterAll(() => app.close());

const ID = '11111111-1111-4111-8111-111111111111';
const bundle = (files: number, size: number) => ({ bundle: { format: 1, name: 'p-big', files: Object.fromEntries(Array.from({ length: files }, (_, i) => [`src/f${i}.ts`, 'x'.repeat(size)])) } });

describe('REQ-FAC-004 插件源码包上传的请求体上限', () => {
  it('NFR-SEC-001 上传路由接受 1 MiB 源码包加封装（≤ 1.5 MiB），超出即 413；其他路由仍为 1,000,000 字节', async () => {
    const at = (payload: unknown, url = `/api/spaces/${ID}/plugins/${ID}/draft`) => app.inject({ method: 'PUT', url, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
    // 1 MiB of source (4 × 256 KiB) plus 500 KiB more: above the app limit, below the route limit.
    const max = bundle(5, 262_144 - 64);
    expect(JSON.stringify(max).length).toBeGreaterThan(1_000_000);
    expect(JSON.stringify(max).length).toBeLessThan(PLUGIN_DRAFT_BODY_LIMIT);
    expect((await at(max)).statusCode).toBe(299);
    const over = bundle(7, 262_144 - 64);
    expect(JSON.stringify(over).length).toBeGreaterThan(PLUGIN_DRAFT_BODY_LIMIT);
    expect((await at(over)).statusCode).toBe(413);
    // Another JSON route keeps the app limit.
    const other = await app.inject({ method: 'POST', url: `/api/spaces/${ID}/plugins`, headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ name: 'p-x', title: 'x'.repeat(1_100_000) }) });
    expect(other.statusCode).toBe(413);
  });
});
