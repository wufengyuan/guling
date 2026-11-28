// Spec 056 package C: the memory routes (memory.yaml) — registered from the document, schema-checked before the handler,
// the principal taken from the request context (never from the body). Built with fastify + registerOpenApi directly
// (the shared buildApp is wired at integration). Synthetic values only.
import Fastify, { type FastifyRequest } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type Principal } from '@guling/core';
import { memoryHandlers, type MemoryApi } from '../src/handlers/memory.ts';
import { operations, registerOpenApi } from '../src/openapi-routes.ts';

const T = '00000000-0000-4000-8000-0000000000aa';
const S = '00000000-0000-4000-8000-0000000000bb';
const ITEM = '00000000-0000-4000-8000-0000000000cc';
const ME = '00000000-0000-4000-8000-0000000000dd';
const principal: Principal = { tenantId: T, memberId: ME, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S, ['member']]]) };
const ITEM_VIEW = { id: ITEM, scope: 'space', spaceId: S, status: 'candidate', source: 'suggested', content: '本科室随访电话统一称"随访专线"（合成）', proposedBy: ME, proposedByName: '演示医生', confirmedBy: null, createdAt: '2026-11-28T00:00:00.000Z', confirmedAt: null, updatedAt: '2026-11-28T00:00:00.000Z', revision: 1, mine: true, canConfirm: false, canEdit: true };

async function authenticate(request: FastifyRequest): Promise<void> {
  if (request.headers.cookie !== 'guling_session=ok') throw new DomainError('unauthenticated', '请先登录');
  request.ctx = { session: {} as never, principal };
}

function build(memory: MemoryApi | undefined) {
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
  app.setErrorHandler((error: Error & { validation?: unknown; statusCode?: number }, request, reply) => {
    if (error instanceof DomainError) return reply.status(error.status).send({ code: error.publicCode, message: error.message, traceId: request.id });
    if (error.validation !== undefined) return reply.status(400).send({ code: 'invalid', message: '请求参数无效', traceId: request.id });
    return reply.status(error.statusCode ?? 500).send({ code: 'internal', message: 'error', traceId: request.id });
  });
  registerOpenApi(app, loadOpenApi('memory'), memoryHandlers({ memory }), authenticate);
  return app;
}

function fake(calls: { op: string; args: unknown[] }[]): MemoryApi {
  const rec = (op: string, result: unknown) => async (...args: unknown[]) => {
    calls.push({ op, args });
    if (op === 'confirm') throw new DomainError('forbidden', '不能确认自己提出的条目', { publicCode: 'self-review' });
    if (op === 'create' && String((args[1] as { content: string }).content).includes('110101199003071234')) throw new DomainError('invalid', '内容疑似包含敏感信息', { publicCode: 'sensitive-content' });
    return result;
  };
  return { list: rec('list', [ITEM_VIEW]), create: rec('create', ITEM_VIEW), update: rec('update', ITEM_VIEW), remove: rec('remove', undefined), confirm: rec('confirm', ITEM_VIEW), reject: rec('reject', undefined), summary: rec('summary', { spaceCandidates: [{ spaceId: S, count: 1 }], members: [] }) } as unknown as MemoryApi;
}

const calls: { op: string; args: unknown[] }[] = [];
const app = build(fake(calls));
const unavailable = build(undefined);
afterAll(async () => {
  await app.close();
  await unavailable.close();
});
const cookie = 'guling_session=ok';

describe('REQ-MEM-001 记忆接口（规格 056 包 C）', () => {
  it('REQ-MEM-001 按文档注册全部操作，未登录 401', async () => {
    for (const op of operations(loadOpenApi('memory'))) expect(app.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), op.path).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/memory?scope=tenant' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/admin/memory/summary' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/memory', payload: { scope: 'tenant', content: 'x' } })).statusCode).toBe(401);
  });

  it('REQ-MEM-002 请求在处理前校验、身份取自会话、错误码到达客户端', async () => {
    const list = await app.inject({ method: 'GET', url: `/api/memory?scope=space&spaceId=${S}`, headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([ITEM_VIEW]);
    expect(calls.at(-1)).toMatchObject({ op: 'list', args: [principal, 'space', S] });
    expect((await app.inject({ method: 'GET', url: '/api/memory?scope=object', headers: { cookie } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/memory', headers: { cookie } })).statusCode).toBe(400);
    const created = await app.inject({ method: 'POST', url: '/api/memory', headers: { cookie }, payload: { scope: 'space', spaceId: S, content: '随访专线（合成）' } });
    expect(created.statusCode).toBe(201);
    expect(calls.at(-1)).toMatchObject({ op: 'create', args: [principal, { scope: 'space', spaceId: S, content: '随访专线（合成）' }] });
    // Unknown fields (a forged proposer, status or tenant) never reach the service.
    for (const payload of [{ scope: 'space', spaceId: S, content: 'x', status: 'confirmed' }, { scope: 'tenant', content: 'x', proposedBy: ME }, { scope: 'tenant', content: '' }, { scope: 'object', content: 'x' }, { scope: 'space', spaceId: 'nope', content: 'x' }]) {
      expect((await app.inject({ method: 'POST', url: '/api/memory', headers: { cookie }, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    const sensitive = await app.inject({ method: 'POST', url: '/api/memory', headers: { cookie }, payload: { scope: 'tenant', content: '联系 110101199003071234' } });
    expect(sensitive.statusCode).toBe(400);
    expect(sensitive.json()).toMatchObject({ code: 'sensitive-content' });
    expect((await app.inject({ method: 'PATCH', url: `/api/memory/${ITEM}`, headers: { cookie }, payload: { content: '改写（合成）', revision: 1 } })).statusCode).toBe(200);
    expect(calls.at(-1)).toMatchObject({ op: 'update', args: [principal, ITEM, '改写（合成）', 1] });
    expect((await app.inject({ method: 'PATCH', url: `/api/memory/${ITEM}`, headers: { cookie }, payload: { content: '缺修订号' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/memory/not-a-uuid', headers: { cookie }, payload: { content: 'x', revision: 1 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/api/memory/${ITEM}/confirm`, headers: { cookie } })).statusCode).toBe(400);
    const self = await app.inject({ method: 'POST', url: `/api/memory/${ITEM}/confirm`, headers: { cookie }, payload: { revision: 1 } });
    expect(self.statusCode).toBe(403);
    expect(self.json()).toMatchObject({ code: 'self-review' });
    expect(calls.at(-1)).toMatchObject({ op: 'confirm', args: [principal, ITEM, 1] });
    expect((await app.inject({ method: 'POST', url: `/api/memory/${ITEM}/reject`, headers: { cookie } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `/api/memory/${ITEM}`, headers: { cookie } })).statusCode).toBe(204);
    expect(calls.at(-1)).toMatchObject({ op: 'remove', args: [principal, ITEM] });
    const summary = await app.inject({ method: 'GET', url: '/api/admin/memory/summary', headers: { cookie } });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toEqual({ spaceCandidates: [{ spaceId: S, count: 1 }], members: [] });
  });

  it('没有记忆服务时 503', async () => {
    const r = await unavailable.inject({ method: 'GET', url: '/api/memory?scope=tenant', headers: { cookie } });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ code: 'memory-unavailable' });
  });
});
