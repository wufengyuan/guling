// Spec 056 package B: the knowledge base routes (docs/04-api/openapi/knowledge.yaml). Transport only: core's
// KnowledgeService decides who may do what (tenant admins every space, space owners their own; otherwise 403 / 404).
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type Principal } from '@guling/core';
import { requireCtx } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** A document of ≤ 1 MB UTF-8 as a JSON string (escapes of line breaks, quotes and control characters) plus the envelope. */
export const KB_BODY_LIMIT = 3 * 1024 * 1024;

/** The service as the routes use it (core `knowledge.KnowledgeService` satisfies it). */
export interface KnowledgeApi {
  list(p: Principal, spaceId: string): Promise<unknown>;
  get(p: Principal, documentId: string): Promise<unknown>;
  create(p: Principal, spaceId: string, input: { title: string; level: string; format?: 'markdown' | 'text'; content: string }): Promise<unknown>;
  addVersion(p: Principal, documentId: string, input: { format?: 'markdown' | 'text'; content: string }): Promise<unknown>;
  retire(p: Principal, documentId: string): Promise<void>;
  chunks(p: Principal, versionId: string): Promise<unknown>;
  search(p: Principal, spaceId: string, query: string): Promise<unknown>;
}

const p = (req: FastifyRequest) => requireCtx(req).principal;
const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;

export function knowledgeHandlers(deps: { knowledge?: KnowledgeApi }): Record<string, Handler> {
  const svc = () => {
    if (deps.knowledge === undefined) throw new DomainError('unavailable', '知识库暂不可用，请稍后再试', { publicCode: 'knowledge-unavailable' });
    return deps.knowledge;
  };
  return {
    listKbDocuments: async (req) => svc().list(p(req), param(req, 'spaceId')),
    async createKbDocument(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(201).send(await svc().create(p(req), param(req, 'spaceId'), req.body as { title: string; level: string; format?: 'markdown' | 'text'; content: string }));
    },
    getKbDocument: async (req) => svc().get(p(req), param(req, 'documentId')),
    async retireKbDocument(req: FastifyRequest, reply: FastifyReply) {
      await svc().retire(p(req), param(req, 'documentId'));
      return reply.status(204).send();
    },
    async addKbVersion(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(201).send(await svc().addVersion(p(req), param(req, 'documentId'), req.body as { format?: 'markdown' | 'text'; content: string }));
    },
    listKbChunks: async (req) => svc().chunks(p(req), param(req, 'versionId')),
    searchKb: async (req) => svc().search(p(req), param(req, 'spaceId'), (req.body as { query: string }).query),
  };
}

/** Route options for `registerOpenApi(app, loadOpenApi('knowledge'), knowledgeHandlers(deps), authenticate, KB_ROUTE_EXTRAS)`. */
export const KB_ROUTE_EXTRAS = { createKbDocument: { bodyLimit: KB_BODY_LIMIT }, addKbVersion: { bodyLimit: KB_BODY_LIMIT } };
