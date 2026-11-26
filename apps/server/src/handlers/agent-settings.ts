// Spec 055: 设置 › 内置插件 / Agent 预设 (docs/04-api/openapi/agent-settings.yaml). Transport only: AgentSettingsService decides.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const p = (req: FastifyRequest) => requireCtx(req).principal;

export function agentSettingsHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = () => {
    if (deps.agentSettings === undefined) throw new DomainError('unavailable', '内置插件设置暂不可用，请稍后再试', { publicCode: 'agent-settings-unavailable' });
    return deps.agentSettings;
  };
  return {
    async getMyAgentSettings(req: FastifyRequest, reply: FastifyReply) {
      return reply.header('cache-control', 'no-store').send(await svc().view(p(req), (req.query as { spaceId: string }).spaceId));
    },
    setMyBuiltinRow: async (req) => {
      const body = req.body as { spaceId: string; enabled: boolean };
      return svc().setRow(p(req), body.spaceId, (req.params as { rowId: string }).rowId, body.enabled);
    },
    setMyDefaultPreset: async (req) => {
      const body = req.body as { spaceId: string; preset: string };
      return svc().setDefaultPreset(p(req), body.spaceId, body.preset);
    },
  };
}
