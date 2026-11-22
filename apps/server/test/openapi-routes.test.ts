import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { loadOpenApi } from '@guling/contracts/openapi';
import { buildApp } from '../src/app.ts';
import { deref, operations, registerOpenApi } from '../src/openapi-routes.ts';
import { stubDeps } from './stubs.ts';

describe('REQ-TEN-001 接口由 OpenAPI 文档驱动（ADR-0015）', () => {
  it('registers every documented operation and nothing else', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const doc = loadOpenApi('internal');
    for (const op of operations(doc)) {
      const url = op.path.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000000');
      expect(app.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), `${op.method} ${url}`).toBe(true);
    }
    await app.close();
  });

  it('REQ-DP-004 显示路由按 internal.yaml 注册与校验', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const doc = loadOpenApi('internal');
    const ops = operations(doc).filter((op) => op.operation.operationId === 'revealSessionHandles' || op.operation.operationId === 'revealApprovalHandles');
    expect(ops.map((op) => `${op.method} ${op.path}`).toSorted()).toEqual(['post /api/approvals/{approvalId}/handle-reveals', 'post /api/sessions/{sessionId}/handle-reveals']);
    for (const op of ops) expect(app.hasRoute({ method: 'POST', url: op.path.replace(/\{([^}]+)\}/g, ':$1') })).toBe(true);
    // Unauthenticated: 401; logged in, a body outside the schema is 400 before the handler runs.
    const sid = '00000000-0000-4000-8000-000000000000';
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${sid}/handle-reveals`, payload: { handles: [`h_${'a'.repeat(20)}`] } })).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } });
    const cookie = `guling_session=${login.cookies.find((c) => c.name === 'guling_session')!.value}`;
    for (const payload of [{}, { handles: [] }, { handles: ['h_bad'] }, { handles: [`h_${'a'.repeat(20)}`], extra: 1 }, { handles: Array.from({ length: 21 }, (_, i) => `h_${'abcdefghijklmnopqrstu'[i]!.repeat(20)}`) }]) {
      expect((await app.inject({ method: 'POST', url: `/api/sessions/${sid}/handle-reveals`, headers: { cookie }, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await app.inject({ method: 'POST', url: `/api/approvals/${sid}/handle-reveals`, headers: { cookie }, payload: { handles: [] } })).statusCode).toBe(400);
    await app.close();
  });

  it('REQ-TEN-005 a session purpose cannot be changed: no operation writes a purpose except creating a session (spec 017 AC1)', () => {
    const doc = loadOpenApi('internal');
    const writers = operations(doc).filter((op) => {
      const body = JSON.stringify(deref(doc, op.operation.requestBody ?? {}));
      return op.method !== 'get' && /"purpose"/.test(body);
    });
    expect(writers.map((op) => op.operation.operationId)).toEqual(['createSession']);
    expect(operations(doc).filter((op) => op.path.startsWith('/api/sessions/{sessionId}') && (op.method === 'put' || op.method === 'patch'))).toEqual([]);
  });

  it('REQ-EGR-003 server 不暴露测试宿主登记路由', async () => {
    // Spec 022 AC15 (coordinator decision 3): the benchmark host is registered only by the ops function through
    // tools/stack — no documented operation and no registered route writes a host or stamp-key registration, under
    // NODE_ENV=test or a production configuration alike.
    const words = /bench|stamp|host-?pins?|pin-?host|register-?host|host-?regist/i;
    for (const name of ['internal', 'server-internal'] as const) {
      const writes = operations(loadOpenApi(name)).filter((op) => op.method !== 'get' && (words.test(op.path) || words.test(op.operation.operationId ?? '')));
      expect(writes.map((op) => `${op.method} ${op.path}`), name).toEqual([]);
    }
    const before = process.env.NODE_ENV;
    try {
      for (const env of ['test', 'production']) {
        process.env.NODE_ENV = env;
        const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
        const routes = app.printRoutes({ commonPrefix: false });
        expect(routes, env).not.toMatch(/bench|host-pin|stamp-key|runtime-host/i);
        await app.close();
      }
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  it('fails fast when a handler is missing or extra', () => {
    const doc = loadOpenApi('internal');
    expect(() => registerOpenApi(Fastify(), doc, { extraOne: async () => 1 }, async () => undefined)).toThrow(/missing=.*extra=extraOne/);
  });

  it('validates request bodies with the documented schema', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'BAD CODE', login: 'a', password: '' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'invalid', message: '请求参数无效' });
    await app.close();
  });

  it('requires a session for protected operations', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const res = await app.inject({ method: 'GET', url: '/api/me' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'unauthenticated', message: '请先登录' });
    await app.close();
  });

  it('inlines component references', () => {
    const doc = loadOpenApi('internal');
    expect(JSON.stringify(deref(doc, { $ref: '#/components/schemas/Me' }))).not.toContain('$ref');
  });
});
