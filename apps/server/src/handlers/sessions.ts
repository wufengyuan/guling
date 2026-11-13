import type { FastifyReply, FastifyRequest } from 'fastify';
import type { InstructionScope, Purpose, SessionRecord, StoredEvent } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** Never exposes instance ids, kernel session ids or credentials (spec 003 AC4). */
export const sessionDto = (s: SessionRecord) => ({
  id: s.id,
  spaceId: s.spaceId,
  purpose: s.purpose,
  preset: s.preset,
  status: s.status,
  title: s.title,
  createdAt: s.createdAt.toISOString(),
  expiresAt: s.expiresAt.toISOString(),
});

type P = { sessionId: string; scope: InstructionScope; scopeId: string; instanceId: string; spaceId: string };
const HEARTBEAT_MS = 15_000;

export function sessionHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = deps.sessions;
  return {
    listSessions: async (req) => (await svc.list(requireCtx(req).principal)).map(sessionDto),
    async createSession(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { spaceId: string; purpose: Purpose; preset?: string };
      return reply.status(201).send(sessionDto(await svc.create(requireCtx(req).principal, body)));
    },
    getSession: async (req) => sessionDto(await svc.get(requireCtx(req).principal, (req.params as P).sessionId)),
    async closeSession(req: FastifyRequest, reply: FastifyReply) {
      await svc.close(requireCtx(req).principal, (req.params as P).sessionId);
      return reply.status(204).send();
    },
    async sendMessage(req: FastifyRequest, reply: FastifyReply) {
      const result = await svc.prompt(requireCtx(req).principal, (req.params as P).sessionId, (req.body as { text: string }).text);
      return reply.status(202).send(result);
    },
    async cancelSession(req: FastifyRequest, reply: FastifyReply) {
      await svc.cancel(requireCtx(req).principal, (req.params as P).sessionId);
      return reply.status(204).send();
    },

    /** SSE: subscribe first, then backfill, de-duplicating by sequence number (spec 003 AC7). */
    async streamSessionEvents(req: FastifyRequest, reply: FastifyReply) {
      const { principal } = requireCtx(req);
      const session = await svc.get(principal, (req.params as P).sessionId);
      const header = req.headers['last-event-id'];
      const query = (req.query as { after?: number }).after;
      let last = Number(Array.isArray(header) ? header[0] : (header ?? query ?? 0)) || 0;
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const pending: StoredEvent[] = [];
      let backfilled = false;
      const send = (e: StoredEvent) => {
        if (e.seq <= last) return;
        last = e.seq;
        res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify({ ...e.payload, at: e.at })}\n\n`);
      };
      const unsubscribe = svc.events.subscribe(session.id, (e) => (backfilled ? send(e) : pending.push(e)));
      const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
      req.raw.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      try {
        for (;;) {
          const page = await svc.events.after(principal.tenantId, session.id, last, 500);
          for (const e of page) send(e);
          if (page.length < 500) break;
        }
      } finally {
        backfilled = true;
        for (const e of pending.splice(0).toSorted((a, b) => a.seq - b.seq)) send(e);
      }
    },

    getInstructions: async (req) => {
      const { scope, scopeId } = req.params as P;
      return { content: await deps.instructions.get(requireCtx(req).principal, scope, scopeId) };
    },
    async putInstructions(req: FastifyRequest, reply: FastifyReply) {
      const { scope, scopeId } = req.params as P;
      await deps.instructions.put(requireCtx(req).principal, scope, scopeId, (req.body as { content: string }).content);
      return reply.status(204).send();
    },
  };
}
