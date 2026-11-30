// Spec 016 AC7: authentication runs before body parsing and schema validation, on both listeners. The test
// enumerates every registered route (HEAD included) instead of trusting the OpenAPI document.
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadOpenApi } from '@guling/contracts/openapi';
import { buildApp } from '../src/app.ts';
import { operations } from '../src/openapi-routes.ts';
import { buildInternalApp } from '../src/internal.ts';
import { stubDeps } from './stubs.ts';

const UUID = '00000000-0000-4000-8000-000000000000';

/** Every (method, path) the router knows, parsed from Fastify's own route tree (children continue the parent's path). */
function routesOf(app: FastifyInstance): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  const stack: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const m = /^(.*?)[├└]── (\S+)(?: \(([A-Z, ]+)\))?$/.exec(line);
    if (m === null) continue;
    const depth = [...m[1]!].length / 4;
    stack.length = depth;
    stack.push(m[2]!);
    for (const method of (m[3] ?? '').split(',').map((s) => s.trim()).filter(Boolean)) out.push({ method, path: stack.join('') });
  }
  return out;
}

const concrete = (path: string) => path.replace(/:tenantCode/g, 'demo-hospital').replace(/:[A-Za-z]+/g, UUID);
const hasBody = (method: string) => method === 'POST' || method === 'PUT' || method === 'PATCH';

/** Sends every route a same-origin request without credentials and a malformed JSON body where a body is allowed. */
async function unauthenticatedSet(app: FastifyInstance, doc: 'internal' | 'server-internal'): Promise<{ open: string[]; statuses: Map<string, number> }> {
  await app.ready();
  const routes = routesOf(app);
  // The parsed tree is complete: every documented operation, plus /healthz on the public listener (spec 043: the public
  // listener also serves authoring.yaml).
  expect(routes.filter((r) => r.method !== 'HEAD')).toHaveLength(operations(loadOpenApi(doc)).length + (doc === 'internal' ? 1 + operations(loadOpenApi('authoring')).length + operations(loadOpenApi('data-gateway')).length + operations(loadOpenApi('admin-console')).length + operations(loadOpenApi('plugin-apps')).length + operations(loadOpenApi('model-providers')).length + operations(loadOpenApi('agent-settings')).length + operations(loadOpenApi('console-governance')).length + operations(loadOpenApi('knowledge')).length + operations(loadOpenApi('memory')).length + operations(loadOpenApi('evaluation')).length + operations(loadOpenApi('artifacts')).length + operations(loadOpenApi('organization')).length + operations(loadOpenApi('space-activities')).length : 0));
  const open: string[] = [];
  const statuses = new Map<string, number>();
  for (const r of routes) {
    const res = await app.inject({
      method: r.method as 'GET',
      url: concrete(r.path),
      headers: hasBody(r.method) ? { 'content-type': 'application/json' } : {},
      ...(hasBody(r.method) ? { payload: '{"truncated": ' } : {}),
    });
    statuses.set(`${r.method} ${r.path}`, res.statusCode);
    if (res.statusCode !== 401) open.push(`${r.method} ${r.path}`);
  }
  return { open: open.toSorted(), statuses };
}

describe('NFR-SEC-002 认证先于请求体解析（规格 016 AC7）', () => {
  it('NFR-SEC-002 the public listener: only login, SSO start/callback and health answer without a session; malformed bodies get 401', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const { open, statuses } = await unauthenticatedSet(app, 'internal');
    expect(open).toEqual(
      [
        'POST /api/auth/login',
        'GET /api/auth/oidc/:tenantCode/start',
        'GET /api/auth/oidc/:tenantCode/callback',
        'GET /healthz',
        'HEAD /healthz',
      ].toSorted(),
    );
    // A malformed body on an authenticated route is 401, not 400: the body was never parsed.
    expect(statuses.get('POST /api/admin/spaces')).toBe(401);
    expect(statuses.get('PUT /api/admin/members/:memberId/sso')).toBe(401);
    // The login route has no session to check: its malformed body is a 400.
    expect(statuses.get('POST /api/auth/login')).toBe(400);
    // No automatic HEAD routes on the SSO endpoints (review L5).
    expect([...statuses.keys()].filter((k) => k.startsWith('HEAD /api/auth/oidc/'))).toEqual([]);
    expect((await app.inject({ method: 'HEAD', url: '/api/auth/oidc/demo-hospital/start' })).statusCode).toBe(404);
    await app.close();
  });

  it('NFR-SEC-002 cross-origin unauthenticated requests are still refused with 403 by the same-origin guard', async () => {
    const app = await buildApp(stubDeps(), { cookieSecure: false, logLevel: 'silent' });
    const res = await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { host: 'guling.hospital.local', origin: 'https://his.hospital.local', 'content-type': 'application/json' }, payload: '{"broken' });
    expect(res.statusCode).toBe(403);
    const sameOrigin = await app.inject({ method: 'POST', url: '/api/admin/spaces', headers: { host: 'guling.hospital.local', origin: 'https://guling.hospital.local', 'content-type': 'application/json' }, payload: '{"broken' });
    expect(sameOrigin.statusCode).toBe(401);
    await app.close();
  });

  it('NFR-SEC-002 the internal listener authenticates the service token before parsing the body', async () => {
    const app = await buildInternalApp(stubDeps(), { logLevel: 'silent' });
    const { open, statuses } = await unauthenticatedSet(app, 'server-internal');
    expect(open).toEqual(['GET /healthz', 'HEAD /healthz']);
    expect(statuses.get('POST /internal/v1/approvals')).toBe(401);
    await app.close();
  });
});
