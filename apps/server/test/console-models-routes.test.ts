// Console model catalogue routes (internal.yaml listModels / putModel): the response carries the reply cap in force and
// whether it was set (2026-11-29, migration 0062) — the schema requires both, so a DTO that drops them is a 500.
// Built with fastify + registerOpenApi on the two documented paths only. Synthetic values only.
import Fastify, { type FastifyRequest } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type ModelEntryView, type Principal } from '@guling/core';
import type { ServerDeps } from '../src/context.ts';
import { consoleHandlers } from '../src/handlers/console.ts';
import { registerOpenApi } from '../src/openapi-routes.ts';

const T = '00000000-0000-4000-8000-0000000000aa';
const ME = '00000000-0000-4000-8000-0000000000dd';
const principal: Principal = { tenantId: T, memberId: ME, platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
const ENTRY: ModelEntryView = { name: 'local-qwen', backend: 'ollama', backendModel: 'qwen', egress: false, keyRef: null, maxOutputTokens: 8192, maxOutputTokensSet: false, updatedAt: new Date('2026-11-29T00:00:00.000Z') };

async function authenticate(request: FastifyRequest): Promise<void> {
  if (request.headers.cookie !== 'guling_session=ok') throw new DomainError('unauthenticated', '请先登录');
  request.ctx = { session: {} as never, principal };
}

const full = loadOpenApi('internal');
const doc = { ...full, paths: { '/api/admin/models': full.paths['/api/admin/models'], '/api/admin/models/{name}': { put: full.paths['/api/admin/models/{name}']!.put } } } as typeof full;
const all = consoleHandlers({ console: { listModels: async () => [ENTRY, { ...ENTRY, name: 'capped', maxOutputTokens: 4096, maxOutputTokensSet: true }], putModel: async () => ENTRY } } as unknown as ServerDeps);
const app = Fastify();
app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => reply.status(error.statusCode ?? 500).send({ code: 'internal', message: String(error.message).slice(0, 200), traceId: request.id }));
registerOpenApi(app, doc, { listModels: all.listModels!, putModel: all.putModel! }, authenticate);
afterAll(async () => app.close());

describe('REQ-MOD-002 控制台模型目录接口带回复上限（规格 054 注记 2026-11-29）', () => {
  it('REQ-MOD-002 GET /api/admin/models 返回生效的回复上限与是否已设置', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/admin/models', headers: { cookie: 'guling_session=ok' } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual([
      { name: 'local-qwen', backend: 'ollama', backendModel: 'qwen', egress: false, keyRef: null, maxOutputTokens: 8192, maxOutputTokensSet: false, updatedAt: '2026-11-29T00:00:00.000Z' },
      { name: 'capped', backend: 'ollama', backendModel: 'qwen', egress: false, keyRef: null, maxOutputTokens: 4096, maxOutputTokensSet: true, updatedAt: '2026-11-29T00:00:00.000Z' },
    ]);
  });

  it('REQ-MOD-002 PUT /api/admin/models/{name} 返回带回复上限的条目', async () => {
    const r = await app.inject({ method: 'PUT', url: '/api/admin/models/local-qwen', headers: { cookie: 'guling_session=ok' }, payload: { backend: 'ollama', backendModel: 'qwen', egress: false } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ name: 'local-qwen', maxOutputTokens: 8192, maxOutputTokensSet: false });
  });
});
