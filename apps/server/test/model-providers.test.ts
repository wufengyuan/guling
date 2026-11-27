// Spec 054: the model provider routes (model-providers.yaml) — registered from the document, schema-checked before the
// handler, the API key reaches the service only (never the response or the request log). Synthetic values only.
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type ModelProviderService, type Principal } from '@guling/core';
import { buildApp } from '../src/app.ts';
import { operations } from '../src/openapi-routes.ts';
import { stubDeps } from './stubs.ts';

const SECRET = 'sk-synthetic-LEAK-CANARY-0123456789';
const SPACE = '00000000-0000-4000-8000-0000000000bb';

function fakeService(calls: { op: string; args: unknown[] }[]): ModelProviderService {
  const rec = (op: string) => async (...args: unknown[]) => {
    calls.push({ op, args });
    if (op === 'remove' && args[1] === 'claude-gate') throw new DomainError('invalid', '平台提供的模型由平台配置，不能在此修改', { publicCode: 'provider-managed' });
    if (op === 'view') return { canManage: false, providers: [], defaultModel: null, spaceDefault: 'claude' };
    if (op === 'setDefaultModel') return args[2];
    if (op === 'test') return { state: 'ok', code: 'ok', model: 'deepseek.deepseek-chat', testedAt: new Date(0).toISOString() };
    if (op === 'discover') return { ok: true, code: 'ok', models: ['deepseek-chat'] };
    return { key: 'tp-deepseek', id: 'deepseek', source: 'tenant', kind: 'deepseek', displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: [], status: { state: 'untested' } };
  };
  return { view: rec('view'), create: rec('create'), update: rec('update'), remove: rec('remove'), discover: rec('discover'), test: rec('test'), setDefaultModel: rec('setDefaultModel') } as unknown as ModelProviderService;
}

describe('规格 054 模型提供商接口', () => {
  it('REQ-MOD-002 按文档注册、未登录 401、请求体在处理前校验；密钥不出现在响应与请求日志中', async () => {
    const lines: string[] = [];
    const calls: { op: string; args: unknown[] }[] = [];
    const app = await buildApp({ ...stubDeps(), modelProviders: fakeService(calls) }, { cookieSecure: false, logLevel: 'trace', logStream: new Writable({ write: (c, _e, cb) => (lines.push(c.toString()), cb()) }) });
    for (const op of operations(loadOpenApi('model-providers'))) expect(app.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), op.path).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/model-providers' })).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } });
    const cookie = `guling_session=${login.cookies.find((c) => c.name === 'guling_session')!.value}`;
    const body = { kind: 'deepseek', displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', apiKey: SECRET };
    const created = await app.inject({ method: 'POST', url: '/api/model-providers', headers: { cookie }, payload: body });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(SECRET);
    expect((calls.at(-1)!.args[1] as { apiKey: string }).apiKey).toBe(SECRET);
    // The server decides the address the gateway uses: no extra fields, unknown kinds or oversized keys pass the schema.
    for (const payload of [{ ...body, url: 'https://evil.test' }, { ...body, kind: 'ollama' }, { ...body, apiKey: 'x'.repeat(5000) }, { kind: 'deepseek', displayName: 'x', baseUrl: 'https://x.test/v1' }]) {
      const r = await app.inject({ method: 'POST', url: '/api/model-providers', headers: { cookie }, payload });
      expect(r.statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
      expect(r.body).not.toContain(SECRET);
    }
    // 2026-11-27: a member's own provider (scope personal) and its mp- key reach the service; unknown scopes do not.
    expect((await app.inject({ method: 'POST', url: '/api/model-providers', headers: { cookie }, payload: { ...body, scope: 'personal' } })).statusCode).toBe(201);
    expect((calls.at(-1)!.args[1] as { scope: string }).scope).toBe('personal');
    expect((await app.inject({ method: 'POST', url: '/api/model-providers', headers: { cookie }, payload: { ...body, scope: 'everyone' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: '/api/model-providers/mp-own00001', headers: { cookie }, payload: { apiKey: SECRET, models: ['gpt-x'] } })).body).not.toContain(SECRET);
    expect(calls.at(-1)).toMatchObject({ op: 'update', args: [expect.anything(), 'mp-own00001', { models: ['gpt-x'] }] });
    expect((await app.inject({ method: 'PUT', url: '/api/me/default-model', headers: { cookie }, payload: { spaceId: SPACE, model: 'mp-own00001.gpt-x' } })).json()).toEqual({ defaultModel: 'mp-own00001.gpt-x' });
    expect((await app.inject({ method: 'PATCH', url: '/api/model-providers/tp-deepseek', headers: { cookie }, payload: { apiKey: SECRET } })).body).not.toContain(SECRET);
    expect((await app.inject({ method: 'PATCH', url: '/api/model-providers/TP..x', headers: { cookie }, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: '/api/model-providers/claude-gate', headers: { cookie } })).json()).toMatchObject({ code: 'provider-managed' });
    expect((await app.inject({ method: 'POST', url: '/api/model-providers/tp-deepseek/test', headers: { cookie }, payload: {} })).json()).toMatchObject({ state: 'ok' });
    expect((await app.inject({ method: 'POST', url: '/api/model-providers/tp-deepseek/discover', headers: { cookie } })).json()).toMatchObject({ models: ['deepseek-chat'] });
    expect((await app.inject({ method: 'GET', url: `/api/model-providers?spaceId=${SPACE}`, headers: { cookie } })).json()).toMatchObject({ canManage: false });
    expect((await app.inject({ method: 'PUT', url: '/api/me/default-model', headers: { cookie }, payload: { spaceId: SPACE, model: 'deepseek.deepseek-chat' } })).json()).toEqual({ defaultModel: 'deepseek.deepseek-chat' });
    expect((await app.inject({ method: 'PUT', url: '/api/me/default-model', headers: { cookie }, payload: { spaceId: SPACE, model: 'Bad Name' } })).statusCode).toBe(400);
    // The principal comes from the session cookie, never the body.
    expect((calls.find((c) => c.op === 'create')!.args[0] as Principal).tenantId).toBe('00000000-0000-4000-8000-0000000000aa');
    await app.close();
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('没有提供商服务时 503', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } });
    const cookie = `guling_session=${login.cookies.find((c) => c.name === 'guling_session')!.value}`;
    expect((await app.inject({ method: 'GET', url: `/api/model-providers?spaceId=${SPACE}`, headers: { cookie } })).statusCode).toBe(503);
    await app.close();
  });
});
