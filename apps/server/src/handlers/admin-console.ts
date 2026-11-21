// Spec 045: the console's read-only routes (admin-console.yaml). Transport and error mapping only: InstallsAdmin and
// DataPluginService authorise (before any lookup), read and cap. Responses are serialised with the document's schemas
// (`additionalProperties: false`), so no key outside them leaves.
import type { FastifyRequest } from 'fastify';
import { DomainError, type InstallScope, type InstallsAdmin } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const p = (req: FastifyRequest) => requireCtx(req).principal;
const params = (req: FastifyRequest) => req.params as Record<string, string>;

export function adminConsoleHandlers(deps: ServerDeps): Record<string, Handler> {
  const installs = (): InstallsAdmin => {
    if (deps.installsAdmin === undefined) throw new DomainError('unavailable', '插件市场暂未启用', { publicCode: 'market-unavailable' });
    return deps.installsAdmin;
  };
  const data = () => {
    if (deps.dataPlugins === undefined) throw new DomainError('unavailable', '数据插件暂不可用', { publicCode: 'data-plugins-unavailable' });
    return deps.dataPlugins;
  };
  return {
    listTenantInstalls: async (req) => {
      const q = req.query as { list?: 'installs' | 'disables'; scope?: InstallScope; spaceId?: string; packageName?: string; cursor?: string };
      return installs().list(p(req), {
        ...(q.list === undefined ? {} : { list: q.list }), ...(q.scope === undefined ? {} : { scope: q.scope }), ...(q.spaceId === undefined ? {} : { spaceId: q.spaceId }),
        ...(q.packageName === undefined ? {} : { packageName: q.packageName }), ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      });
    },
    getDataPluginSpaces: async (req) => data().spacesOf(p(req), params(req).installId!),
    listSpaceDataPlugins: async (req) => data().forSpace(p(req), params(req).spaceId!),
  };
}
