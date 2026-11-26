// Spec 054: model providers (docs/04-api/openapi/model-providers.yaml). Transport only: ModelProviderService decides.
// The request body's `apiKey` goes to the service (and from there only to OpenBao) — never echoed, logged or audited.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const p = (req: FastifyRequest) => requireCtx(req).principal;
const key = (req: FastifyRequest) => (req.params as { providerKey: string }).providerKey;

export function modelProviderHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = () => {
    if (deps.modelProviders === undefined) throw new DomainError('unavailable', '模型提供商暂不可用，请稍后再试', { publicCode: 'provider-gateway-unavailable' });
    return deps.modelProviders;
  };
  return {
    async listModelProviders(req: FastifyRequest, reply: FastifyReply) {
      const spaceId = (req.query as { spaceId?: string }).spaceId;
      return reply.header('cache-control', 'no-store').send(await svc().view(p(req), spaceId));
    },
    async createModelProvider(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(201).send(await svc().create(p(req), req.body as Record<string, unknown>));
    },
    updateModelProvider: async (req) => svc().update(p(req), key(req), req.body as Record<string, unknown>),
    async deleteModelProvider(req: FastifyRequest, reply: FastifyReply) {
      await svc().remove(p(req), key(req));
      return reply.status(204).send();
    },
    discoverProviderModels: async (req) => svc().discover(p(req), key(req)),
    testModelProvider: async (req) => svc().test(p(req), key(req), (req.body as { model?: string } | undefined)?.model),
    setMyDefaultModel: async (req) => {
      const body = req.body as { spaceId: string; model: string | null };
      return { defaultModel: await svc().setDefaultModel(p(req), body.spaceId, body.model) };
    },
  };
}
