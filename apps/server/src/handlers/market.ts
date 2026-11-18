// Spec 041: plugin market routes (internal.yaml tag `market`). Transport only: every operation is delegated to the
// market service of the composition root. Without one (the service is wired in the steps after T008 of spec 041), every
// market operation is refused with 503 `market-unavailable` — fail closed, never a partial market.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

import { MARKET_OPERATIONS } from '../market-api.ts';

export const marketUnavailable = () => new DomainError('unavailable', '插件市场暂未启用', { publicCode: 'market-unavailable' });

export function marketHandlers(deps: ServerDeps): Record<string, Handler> {
  const out: Record<string, Handler> = {};
  for (const op of MARKET_OPERATIONS) {
    out[op] = async (req: FastifyRequest, reply: FastifyReply) => {
      const fn = deps.market?.[op];
      if (fn === undefined) throw marketUnavailable();
      const r = await fn({ principal: requireCtx(req).principal, params: (req.params ?? {}) as Record<string, string>, query: (req.query ?? {}) as Record<string, unknown>, body: req.body });
      if (r !== null && typeof r === 'object' && 'status' in r && typeof (r as { status: unknown }).status === 'number') {
        const { status, body } = r as { status: number; body?: unknown };
        return status === 204 ? reply.status(204).send() : reply.status(status).send(body);
      }
      return r;
    };
  }
  return out;
}
