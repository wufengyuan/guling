// Builds the Fastify application from injected services (tests use fakes, main.ts wires PostgreSQL).
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError } from '@guling/core';
import { SESSION_COOKIE, type ServerDeps, type ServerOptions } from './context.ts';
import { adminHandlers } from './handlers/admin.ts';
import { personalHandlers } from './handlers/personal.ts';
import { accessHandlers } from './handlers/access.ts';
import { approvalHandlers } from './handlers/approvals.ts';
import { consoleHandlers, forensicErrorHandler } from './handlers/console.ts';
import { authHandlers } from './handlers/auth.ts';
import { oidcErrorHandler, oidcHandlers } from './handlers/oidc.ts';
import { presetHandlers } from './handlers/presets.ts';
import { pluginHandlers } from './handlers/plugins.ts';
import { marketHandlers } from './handlers/market.ts';
import { authoringHandlers } from './handlers/authoring.ts';
import { dataPluginHandlers } from './handlers/data-plugins.ts';
import { adminConsoleHandlers } from './handlers/admin-console.ts';
import { PLUGIN_APP_FETCH_BODY_LIMIT, pluginAppHandlers } from './handlers/plugin-apps.ts';
import { sessionHandlers } from './handlers/sessions.ts';
import { modelProviderHandlers } from './handlers/model-providers.ts';
import { agentSettingsHandlers } from './handlers/agent-settings.ts';
import { consoleGovernanceHandlers } from './handlers/console-governance.ts';
import { KB_ROUTE_EXTRAS, knowledgeHandlers } from './handlers/knowledge.ts';
import { memoryHandlers } from './handlers/memory.ts';
import { evaluationHandlers } from './handlers/evaluation.ts';
import { artifactHandlers } from './handlers/artifacts.ts';
import { revealHandlers } from './handle-reveal.ts';
import { registerOpenApi } from './openapi-routes.ts';
import { organizationHandlers } from './handlers/organization.ts';
import { activityHandlers } from './handlers/activities.ts';

export { SESSION_COOKIE, oidcStateCookie, requireCtx, type RequestContext, type ServerDeps, type ServerOptions } from './context.ts';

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
  // Spec 023 AC10 (defence in depth): reveal requests and responses are never logged; these paths stay redacted anyway.
  '*.value',
  '*.handles',
];

/**
 * Request logs keep the path only (spec 016 AC4, review L3): SSO callbacks carry the authorization code and state in
 * the query, and path normalisation by proxies (`/api//auth/oidc/…`) must not decide whether they are logged.
 */
export function loggedUrl(url: string): string {
  const i = url.indexOf('?');
  return i === -1 ? url : url.slice(0, i);
}

function sameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return host !== undefined && new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** `putPluginDraft` request body limit: 1.5 MiB (internal.yaml; the database bounds the stored bundle the same way). */
export const PLUGIN_DRAFT_BODY_LIMIT = 1_572_864;
/** Spec 052: a message with 5 images of 5 MiB (base64: 4/3) plus text and JSON (36 MiB; edge has the same limit). */
export const MESSAGE_BODY_LIMIT = 36 * 1024 * 1024;

export async function buildApp(deps: ServerDeps, options: ServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: options.logLevel ?? 'info',
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      serializers: {
        req: (request: FastifyRequest) => ({ method: request.method, url: loggedUrl(request.url), host: request.host, remoteAddress: request.ip, remotePort: request.socket?.remotePort }),
      },
      ...(options.logStream ? { stream: options.logStream } : {}),
    },
    trustProxy: options.trustedProxies && options.trustedProxies.length > 0 ? options.trustedProxies : false,
    bodyLimit: 1_000_000,
    // Fail closed: undeclared fields are rejected (400), not silently stripped (Fastify's default removeAdditional).
    ajv: { customOptions: { removeAdditional: false } },
    genReqId: () => crypto.randomUUID(),
    // Malformed URLs never reach a route: the SSO paths still answer with their fixed redirect, everything else with a
    // generic 400 that does not echo the URL (spec 016 AC2).
    frameworkErrors: (_error, request, rawReply) => {
      const reply = rawReply as unknown as FastifyReply;
      if (request.url.startsWith('/api/auth/oidc/')) return reply.redirect('/login?error=sso-failed', 302);
      return reply.status(400).send({ code: 'invalid', message: '请求无效', traceId: request.id });
    },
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

  // Spec 041: archive uploads (`application/octet-stream`) reach the market handlers as a stream; they hash and chunk
  // it with their own size limit (413 `archive-too-large` as soon as it is exceeded). No other route declares this type.
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) => done(null, payload));

  app.setErrorHandler((error, request, reply) => {
    const traceId = request.id;
    if (error instanceof DomainError) return reply.status(error.status).send({ code: error.publicCode, message: error.message, ...(error.details ? { details: error.details } : {}), traceId });
    const e = error as { validation?: unknown; statusCode?: number; code?: string; message: string };
    if (e.validation !== undefined) return reply.status(400).send({ code: 'invalid', message: '请求参数无效', details: [e.message], traceId });
    if (e.code === '23505') return reply.status(409).send({ code: 'conflict', message: '数据已存在', traceId });
    if (e.statusCode !== undefined && e.statusCode < 500) return reply.status(e.statusCode).send({ code: 'invalid', message: '请求无效', traceId });
    request.log.error({ err: { type: (error as Error).name, code: e.code } }, 'unhandled error');
    return reply.status(500).send({ code: 'internal', message: '服务器内部错误', traceId });
  });

  // Fastify's default 404 logs and answers with the full URL, query string included (review L3): neither is kept.
  app.setNotFoundHandler((request, reply) => reply.status(404).send({ code: 'not-found', message: '接口不存在', traceId: request.id }));

  const authenticate = async (request: FastifyRequest): Promise<void> => {
    const session = await deps.webSessions.authenticate(request.cookies[SESSION_COOKIE]);
    if (session === undefined) throw new DomainError('unauthenticated', '请先登录');
    const principal = await deps.tenancy.principal(session.tenantId, session.memberId);
    request.ctx = { session, principal };
  };

  registerOpenApi(
    app,
    loadOpenApi('internal'),
    { ...authHandlers(deps, options), ...oidcHandlers(deps, options), ...adminHandlers(deps), ...personalHandlers(deps), ...sessionHandlers(deps, options.sseHeartbeatMs), ...approvalHandlers(deps), ...revealHandlers(deps), ...consoleHandlers(deps), ...accessHandlers(deps, options.sseHeartbeatMs), ...presetHandlers(deps), ...pluginHandlers(deps), ...marketHandlers(deps) },
    authenticate,
    // No automatic HEAD routes on the SSO endpoints (review L5): a HEAD must not start a login or spend a code.
    {
      getOidcStart: { errorHandler: oidcErrorHandler, exposeHeadRoute: false },
      oidcCallback: { errorHandler: oidcErrorHandler, exposeHeadRoute: false },
      exportForensicPackage: { errorHandler: forensicErrorHandler },
      // Spec 038 (independent review I3): a source bundle (≤ 1 MiB of text) plus JSON escaping and the envelope.
      putPluginDraft: { bodyLimit: PLUGIN_DRAFT_BODY_LIMIT },
      // Spec 052: up to 5 images of ≤ 5 MiB as base64 plus the text and the envelope.
      sendMessage: { bodyLimit: MESSAGE_BODY_LIMIT },
    },
  );
  // Spec 043: the authoring routes (their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('authoring'), authoringHandlers(deps), authenticate);
  // Spec 044: data plugins and the data gateway (their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('data-gateway'), dataPluginHandlers(deps), authenticate);
  // Spec 045: the console's read-only routes (their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('admin-console'), adminConsoleHandlers(deps), authenticate);
  // Spec 051: DSH plugin apps (their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('plugin-apps'), pluginAppHandlers(deps), authenticate, { fetchPluginApp: { bodyLimit: PLUGIN_APP_FETCH_BODY_LIMIT } });
  // Spec 054: model providers (设置 › 模型; their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('model-providers'), modelProviderHandlers(deps), authenticate);
  // Spec 055: 设置 › 内置插件 / Agent 预设 (their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('agent-settings'), agentSettingsHandlers(deps), authenticate);
  // Spec 056 package A: the console's governance overview (their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('console-governance'), consoleGovernanceHandlers(deps), authenticate);
  // Spec 056 package B: the knowledge base (their own document; the upload routes take up to 3 MiB).
  registerOpenApi(app, loadOpenApi('knowledge'), knowledgeHandlers(deps), authenticate, KB_ROUTE_EXTRAS);
  // Spec 056 package C: memory items (their own document, same authentication and error conventions).
  registerOpenApi(app, loadOpenApi('memory'), memoryHandlers(deps), authenticate);
  // Spec 056 package D: evaluation and feedback, the artifact center (their own documents).
  registerOpenApi(app, loadOpenApi('evaluation'), evaluationHandlers(deps), authenticate);
  registerOpenApi(app, loadOpenApi('artifacts'), artifactHandlers(deps), authenticate);
  // Spec 057 P0: org structure and space hierarchy (team spaces).
  registerOpenApi(app, loadOpenApi('organization'), organizationHandlers(deps), authenticate);
  // Spec 057 P0-3: space activities and group chat (step 1).
  registerOpenApi(app, loadOpenApi('space-activities'), activityHandlers(deps), authenticate);
  app.get('/healthz', async () => ({ ok: true }));
  return app;
}
