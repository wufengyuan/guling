// Internal API for the data plane (spec 010, ADR-0018): listens on the app network address only. Callers present
// an internal service token (aud guling-server, sub data-plane, typ internal); contexts are re-checked here.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { loadOpenApi } from '@guling/contracts/openapi';
import { DomainError, type CredentialContext } from '@guling/core';
import type { ServerDeps } from './context.ts';
import { registerOpenApi } from './openapi-routes.ts';

interface Body {
  approvalId: string;
  context: CredentialContext;
  kind: 'question' | 'write';
  question?: string;
  options?: string[];
  connector?: string;
  tool?: string;
  title?: string;
  args?: Record<string, unknown>;
}

export async function buildInternalApp(deps: ServerDeps, options: { logLevel?: string } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: options.logLevel ?? 'info' }, bodyLimit: 64 * 1024, ajv: { customOptions: { removeAdditional: false } } });
  app.setErrorHandler((error, request, reply) => {
    // Spec 024 AC30: the public code (e.g. `executor-limit`) reaches the data plane, which maps it to the tool's text.
    if (error instanceof DomainError) return reply.status(error.status).send({ code: error.publicCode, message: error.message, traceId: request.id });
    const e = error as { validation?: unknown; statusCode?: number };
    if (e.validation !== undefined) return reply.status(400).send({ code: 'invalid', message: '请求参数无效', traceId: request.id });
    if (e.statusCode !== undefined && e.statusCode < 500) return reply.status(e.statusCode).send({ code: 'invalid', message: '请求无效', traceId: request.id });
    request.log.error({ err: { type: (error as Error).name } }, 'internal api error');
    return reply.status(503).send({ code: 'unavailable', message: '服务暂不可用', traceId: request.id });
  });

  // Registered as a route-level onRequest hook: the token is checked before the body is read (spec 016 AC7).
  const authenticate = async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization;
    try {
      deps.internalVerifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-server', sub: 'data-plane', typ: 'internal' });
    } catch {
      request.log.error({ event: 'internal.token-rejected', level: 'alert' }, 'internal token rejected');
      throw new DomainError('unauthenticated', '未认证');
    }
  };

  /** The data plane derived the context from a credential; the server still checks it (fail closed). */
  const live = async (ctx: CredentialContext) => {
    if (!(await deps.sessions.isLiveContext(ctx))) throw new DomainError('forbidden', '会话已结束或与凭据不一致');
  };

  registerOpenApi(
    app,
    loadOpenApi('server-internal'),
    {
      getInternalHealth: async () => ({ ok: true }),
      createApproval: async (req, reply) => {
        const b = req.body as Body;
        await live(b.context);
        // Spec 024 AC23 / security review M1: the server's own check — no approval from an executor session or in a turn
        // opened by an executor's result, whatever the data plane decided.
        if ((b.context.parentSessionId ?? null) !== null || deps.sessions.turnOf(b.context.sessionId)?.origin === 'executor') throw new DomainError('forbidden', '执行者回合中不能再委派或发起需要审批的操作', { publicCode: 'executor-turn-restricted' });
        const a =
          b.kind === 'question'
            ? await deps.approvals.ask(b.context, { question: b.question!, ...(b.options ? { options: b.options } : {}) }, b.approvalId)
            : await deps.approvals.requestWrite(b.context, { connector: b.connector!, tool: b.tool!, title: b.title!, args: b.args! }, b.approvalId);
        return reply.status(201).send({ approvalId: a.id });
      },
      withdrawApproval: async (req, reply) => {
        await deps.approvals.withdraw((req.body as { tenantId: string }).tenantId, (req.params as { approvalId: string }).approvalId);
        return reply.status(204).send();
      },
      postSessionEvent: async (req, reply) => {
        const b = req.body as { tenantId: string; sessionId: string; type: 'pep.decision'; payload: Record<string, unknown> };
        if (!(await deps.sessions.isActive(b.tenantId, b.sessionId))) throw new DomainError('not-found', '会话不存在或已结束');
        // Spec 024 AC11: an executor's decision goes to its parent's stream with the executor id; the child writes none.
        const child = await deps.executors?.parentOf(b.tenantId, b.sessionId);
        if (child !== undefined) {
          if (!(await deps.sessions.isActive(b.tenantId, child.parentSessionId))) throw new DomainError('not-found', '会话不存在或已结束');
          await deps.sessions.events.append(b.tenantId, child.parentSessionId, b.type, { ...b.payload, executorId: child.executorId });
          return reply.status(204).send();
        }
        await deps.sessions.events.append(b.tenantId, b.sessionId, b.type, b.payload);
        return reply.status(204).send();
      },
      createExecutor: async (req, reply) => {
        const b = req.body as { context: CredentialContext; executorId: string; task: string; tools?: string[] };
        if (deps.executors === undefined) throw new DomainError('unavailable', '执行者暂不可用，请稍后再试', { publicCode: 'executor-unavailable' });
        // The context's parentSessionId is never used: the executor service reads the caller's row (AC2).
        await live(b.context);
        const out = await deps.executors.start(b.context, { executorId: b.executorId, task: b.task, ...(b.tools === undefined ? {} : { tools: b.tools }) });
        return reply.status(201).send(out);
      },
    },
    authenticate,
  );
  return app;
}
