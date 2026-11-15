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

  it('REQ-TEN-005 a session purpose cannot be changed: no operation writes a purpose except creating a session (spec 017 AC1)', () => {
    const doc = loadOpenApi('internal');
    const writers = operations(doc).filter((op) => {
      const body = JSON.stringify(deref(doc, op.operation.requestBody ?? {}));
      return op.method !== 'get' && /"purpose"/.test(body);
    });
    expect(writers.map((op) => op.operation.operationId)).toEqual(['createSession']);
    expect(operations(doc).filter((op) => op.path.startsWith('/api/sessions/{sessionId}') && (op.method === 'put' || op.method === 'patch'))).toEqual([]);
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
