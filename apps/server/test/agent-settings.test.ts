// Spec 055: the 设置 › 内置插件 / Agent 预设 routes (agent-settings.yaml) — registered from the document, schema-checked
// before the handler, the principal taken from the session cookie. Synthetic values only.
import { describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type AgentSettingsService, type Principal } from '@guling/core';
import { buildApp } from '../src/app.ts';
import { operations } from '../src/openapi-routes.ts';
import { stubDeps } from './stubs.ts';

const SPACE = '00000000-0000-4000-8000-0000000000bb';
const VIEW = { policy: 'personal', defaultPreset: 'standard', modes: [], rows: [] };

function fakeService(calls: { op: string; args: unknown[] }[]): AgentSettingsService {
  const rec = (op: string) => async (...args: unknown[]) => {
    calls.push({ op, args });
    if (op === 'setRow' && args[2] === 'tool-web') throw new DomainError('conflict', '该插件已由平台停用，不能在这里开启', { publicCode: 'row-platform-disabled' });
    if (op === 'setDefaultPreset' && args[2] === 'cordis') throw new DomainError('invalid', '该预设不能设为新任务默认', { publicCode: 'preset-not-selectable' });
    return VIEW;
  };
  return { view: rec('view'), setRow: rec('setRow'), setDefaultPreset: rec('setDefaultPreset') } as unknown as AgentSettingsService;
}

async function login(app: Awaited<ReturnType<typeof buildApp>>) {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: 'demo', login: 'alice', password: 'secret-password-1' } });
  return `guling_session=${r.cookies.find((c) => c.name === 'guling_session')!.value}`;
}

describe('规格 055 内置插件与 Agent 预设接口', () => {
  it('REQ-SES-010 按文档注册、未登录 401、请求体在处理前校验、身份取自会话', async () => {
    const calls: { op: string; args: unknown[] }[] = [];
    const app = await buildApp({ ...stubDeps(), agentSettings: fakeService(calls) }, { cookieSecure: false, logLevel: 'silent' });
    for (const op of operations(loadOpenApi('agent-settings'))) expect(app.hasRoute({ method: op.method.toUpperCase() as 'GET', url: op.path.replace(/\{([^}]+)\}/g, ':$1') }), op.path).toBe(true);
    expect((await app.inject({ method: 'GET', url: `/api/me/agent-settings?spaceId=${SPACE}` })).statusCode).toBe(401);
    const cookie = await login(app);
    const got = await app.inject({ method: 'GET', url: `/api/me/agent-settings?spaceId=${SPACE}`, headers: { cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.headers['cache-control']).toBe('no-store');
    expect((await app.inject({ method: 'GET', url: '/api/me/agent-settings', headers: { cookie } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/me/agent-settings/rows/tool-bash', headers: { cookie }, payload: { spaceId: SPACE, enabled: false } })).statusCode).toBe(200);
    expect(calls.at(-1)).toMatchObject({ op: 'setRow', args: [expect.anything(), SPACE, 'tool-bash', false] });
    expect((calls.at(-1)!.args[0] as Principal).tenantId).toBe('00000000-0000-4000-8000-0000000000aa');
    // REQ-PLG-003: a platform-disabled row cannot be switched on (the service decides; the code reaches the client).
    const refused = await app.inject({ method: 'PUT', url: '/api/me/agent-settings/rows/tool-web', headers: { cookie }, payload: { spaceId: SPACE, enabled: true } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'row-platform-disabled' });
    for (const payload of [{ spaceId: SPACE }, { spaceId: 'x', enabled: true }, { spaceId: SPACE, enabled: true, tenantId: 'other' }]) {
      expect((await app.inject({ method: 'PUT', url: '/api/me/agent-settings/rows/tool-bash', headers: { cookie }, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await app.inject({ method: 'PUT', url: '/api/me/agent-settings/rows/..%2Fx', headers: { cookie }, payload: { spaceId: SPACE, enabled: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/me/agent-settings/default-preset', headers: { cookie }, payload: { spaceId: SPACE, preset: 'minimal' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/me/agent-settings/default-preset', headers: { cookie }, payload: { spaceId: SPACE, preset: 'preset:ward-notes' } })).statusCode).toBe(200);
    // The schema refuses anything but standard / minimal / preset:<name>: ptc and cordis never reach the service.
    for (const preset of ['ptc', 'cordis', 'preset:', 'preset:Bad']) {
      expect((await app.inject({ method: 'PUT', url: '/api/me/agent-settings/default-preset', headers: { cookie }, payload: { spaceId: SPACE, preset } })).statusCode, preset).toBe(400);
    }
    await app.close();
  });

  it('没有设置服务时 503', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const cookie = await login(app);
    expect((await app.inject({ method: 'GET', url: `/api/me/agent-settings?spaceId=${SPACE}`, headers: { cookie } })).statusCode).toBe(503);
    await app.close();
  });
});
