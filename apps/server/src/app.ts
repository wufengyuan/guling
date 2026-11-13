// Builds the Fastify application from injected services (tests use fakes, main.ts wires PostgreSQL).
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError } from '@guling/core';
import { SESSION_COOKIE, type ServerDeps, type ServerOptions } from './context.ts';
import { adminHandlers } from './handlers/admin.ts';
import { approvalHandlers } from './handlers/approvals.ts';
import { consoleHandlers } from './handlers/console.ts';
import { authHandlers } from './handlers/auth.ts';
import { sessionHandlers } from './handlers/sessions.ts';
import { registerMcp } from './mcp.ts';
import { registerOpenApi } from './openapi-routes.ts';

export { SESSION_COOKIE, requireCtx, type RequestContext, type ServerDeps, type ServerOptions } from './context.ts';

/** Paths redacted from every log line (spec 002 AC7b). */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-guling-session"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.token',
  '*.credential',
  'body.password',
];

function sameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return host !== undefined && new URL(origin).host === host;
  } catch {
    return false;
  }
}

export async function buildApp(deps: ServerDeps, options: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: options.logLevel ?? 'info', redact: { paths: REDACT_PATHS, censor: '[REDACTED]' }, ...(options.logStream ? { stream: options.logStream } : {}) },
    trustProxy: options.trustedProxies && options.trustedProxies.length > 0 ? options.trustedProxies : false,
    bodyLimit: 1_000_000,
    // Fail closed: undeclared fields are rejected (400), not silently stripped (Fastify's default removeAdditional).
    ajv: { customOptions: { removeAdditional: false } },
    genReqId: () => crypto.randomUUID(),
  });
  await app.register(cookie);
  // API responses carry personal data: never stored by browsers on shared ward computers (spec 006 review L3).
  app.addHook('onSend', async (request, reply) => {
    if (request.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });
  // CSRF beyond SameSite=Strict: a sibling sub-domain of the hospital intranet is "same site", so state-changing
  // API requests must also be same-origin when the browser says where they come from (spec 006 review L5).
  app.addHook('onRequest', async (request) => {
    if (request.method === 'GET' || request.method === 'HEAD' || !request.url.startsWith('/api/')) return;
    const site = request.headers['sec-fetch-site'];
    const origin = request.headers.origin;
    const crossSite = (site !== undefined && site !== 'same-origin' && site !== 'none') || (origin !== undefined && !sameOrigin(origin, request.headers.host));
    if (crossSite) throw new DomainError('forbidden', '请求来源不被允许');
  });

  app.setErrorHandler((error, request, reply) => {
    const traceId = request.id;
    if (error instanceof DomainError) return reply.status(error.status).send({ code: error.code, message: error.message, traceId });
    const e = error as { validation?: unknown; statusCode?: number; code?: string; message: string };
    if (e.validation !== undefined) return reply.status(400).send({ code: 'invalid', message: '请求参数无效', details: [e.message], traceId });
    if (e.code === '23505') return reply.status(409).send({ code: 'conflict', message: '数据已存在', traceId });
    if (e.statusCode !== undefined && e.statusCode < 500) return reply.status(e.statusCode).send({ code: 'invalid', message: '请求无效', traceId });
    request.log.error({ err: { type: (error as Error).name, code: e.code } }, 'unhandled error');
    return reply.status(500).send({ code: 'internal', message: '服务器内部错误', traceId });
  });

  const authenticate = async (request: FastifyRequest): Promise<void> => {
    const session = await deps.webSessions.authenticate(request.cookies[SESSION_COOKIE]);
    if (session === undefined) throw new DomainError('unauthenticated', '请先登录');
    const principal = await deps.tenancy.principal(session.tenantId, session.memberId);
    request.ctx = { session, principal };
  };

  registerOpenApi(app, loadOpenApi('internal'), { ...authHandlers(deps, options), ...adminHandlers(deps), ...sessionHandlers(deps, options.sseHeartbeatMs), ...approvalHandlers(deps), ...consoleHandlers(deps) }, authenticate);
  // Only when this server provides the `guling` mount (spec 004); otherwise there is no second tool entry point.
  if (options.hitl === true) registerMcp(app, deps);
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}
