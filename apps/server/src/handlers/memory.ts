// Spec 056 package C: memory items (docs/04-api/openapi/memory.yaml). Transport only: MemoryService decides who may see,
// propose, confirm, edit or delete, and checks the content. The principal always comes from the session.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type Principal } from '@guling/core';
import { requireCtx } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

type Scope = 'tenant' | 'space' | 'member';

/** The part of core's MemoryService these routes call (structural, so the handler does not depend on its file). */
export interface MemoryApi {
  list(p: Principal, scope: Scope, spaceId: string | null): Promise<unknown>;
  create(p: Principal, input: { scope: Scope; spaceId?: string | null; content: string }): Promise<unknown>;
  update(p: Principal, id: string, content: string, revision: number): Promise<unknown>;
  remove(p: Principal, id: string): Promise<void>;
  confirm(p: Principal, id: string, revision: number): Promise<unknown>;
  reject(p: Principal, id: string): Promise<void>;
  summary(p: Principal): Promise<unknown>;
}

const p = (req: FastifyRequest) => requireCtx(req).principal;
const id = (req: FastifyRequest) => (req.params as { itemId: string }).itemId;

export function memoryHandlers(deps: { memory?: MemoryApi | undefined }): Record<string, Handler> {
  const svc = () => {
    if (deps.memory === undefined) throw new DomainError('unavailable', '记忆管理暂不可用，请稍后再试', { publicCode: 'memory-unavailable' });
    return deps.memory;
  };
  return {
    listMemory: async (req) => {
      const q = req.query as { scope: Scope; spaceId?: string };
      return svc().list(p(req), q.scope, q.spaceId ?? null);
    },
    async createMemory(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { scope: Scope; spaceId?: string; content: string };
      return reply.code(201).send(await svc().create(p(req), { scope: body.scope, spaceId: body.spaceId ?? null, content: body.content }));
    },
    updateMemory: async (req) => {
      const body = req.body as { content: string; revision: number };
      return svc().update(p(req), id(req), body.content, body.revision);
    },
    async deleteMemory(req: FastifyRequest, reply: FastifyReply) {
      await svc().remove(p(req), id(req));
      return reply.code(204).send();
    },
    confirmMemory: async (req) => svc().confirm(p(req), id(req), (req.body as { revision: number }).revision),
    async rejectMemory(req: FastifyRequest, reply: FastifyReply) {
      await svc().reject(p(req), id(req));
      return reply.code(204).send();
    },
    getMemorySummary: async (req) => svc().summary(p(req)),
  };
}
