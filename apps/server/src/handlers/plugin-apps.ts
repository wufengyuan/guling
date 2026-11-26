// Spec 051: DSH plugin apps (docs/04-api/openapi/plugin-apps.yaml). Transport only: the service in @guling/core decides.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type PluginAppHttpRequest } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** `fetchPluginApp` body limit: 16 MiB as base64 plus the envelope (the edge allows the same). */
export const PLUGIN_APP_FETCH_BODY_LIMIT = 23 * 1024 * 1024;

export function pluginAppHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = () => {
    if (deps.pluginApps === undefined) throw new DomainError('unavailable', '插件界面暂不可用，请稍后再试', { publicCode: 'plugin-app-unavailable' });
    return deps.pluginApps;
  };
  const sid = (req: FastifyRequest) => (req.params as { sessionId: string }).sessionId;
  return {
    async listPluginApps(req: FastifyRequest, reply: FastifyReply) {
      if (deps.pluginApps === undefined) return reply.header('cache-control', 'no-store').send({ apps: [] });
      return reply.header('cache-control', 'no-store').send(await deps.pluginApps.list(requireCtx(req).principal, sid(req)));
    },
    async getPluginLoadStatus(req: FastifyRequest, reply: FastifyReply) {
      if (deps.pluginApps === undefined) return reply.header('cache-control', 'no-store').send({ running: false, plugins: [] });
      return reply.header('cache-control', 'no-store').send(await deps.pluginApps.status(requireCtx(req).principal, sid(req)));
    },
    async getPluginAppModule(req: FastifyRequest, reply: FastifyReply) {
      const r = await svc().module(requireCtx(req).principal, sid(req), (req.query as { app: string }).app);
      return reply.header('cache-control', 'no-store').send(r);
    },
    async fetchPluginApp(req: FastifyRequest, reply: FastifyReply) {
      const { app, ...r } = req.body as PluginAppHttpRequest & { app: string };
      return reply.header('cache-control', 'no-store').send(await svc().fetch(requireCtx(req).principal, sid(req), app, r));
    },
  };
}
