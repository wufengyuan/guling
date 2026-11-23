// Spec 044 AC19: data plugin and data gateway routes (data-gateway.yaml). Transport only: DataPluginService decides
// (roles, rules, audit). Response objects follow the document's schemas (Fastify serialises with them).
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type dataPlugins } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const p = (req: FastifyRequest) => requireCtx(req).principal;
const params = (req: FastifyRequest) => req.params as Record<string, string>;

const allowlistDto = (r: dataPlugins.AllowlistRow) => ({ entryId: r.id, tenantId: r.tenantId, cidr: r.cidr, ports: r.ports, ...(r.hostSuffix === null ? {} : { hostSuffix: r.hostSuffix }), ...(r.note === '' ? {} : { note: r.note }), createdAt: r.createdAt.toISOString() });
const sourceDto = (s: dataPlugins.DataSourceRow) => ({
  sourceId: s.id, name: s.name, protocol: s.protocol, hostname: s.hostname, port: s.port, state: s.state, ...(s.disabledReason === null ? {} : { disabledReason: s.disabledReason }),
  pinned: s.pinned, pinnedAt: s.pinnedAt.toISOString(), ...(s.allowlistEntryId === null ? {} : { allowlistEntryId: s.allowlistEntryId }), bindings: s.bindings,
});

export function dataPluginHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = (): dataPlugins.DataPluginService => {
    if (deps.dataPlugins === undefined) throw new DomainError('unavailable', '数据插件暂不可用', { publicCode: 'data-runner-unavailable' });
    return deps.dataPlugins;
  };
  return {
    listDataAllowlist: async (req) => (await svc().listAllowlist(p(req), String((req.query as { tenantId: string }).tenantId))).map(allowlistDto),
    createDataAllowlistEntry: async (req, reply: FastifyReply) => reply.status(201).send(allowlistDto(await svc().createAllowlistEntry(p(req), req.body as never))),
    deleteDataAllowlistEntry: async (req, reply: FastifyReply) => {
      await svc().deleteAllowlistEntry(p(req), params(req).entryId!);
      return reply.status(204).send();
    },
    listDataRunners: async (req) => svc().listRunners(p(req)),
    listDataCredentialRefs: async (req) => ({ refs: await svc().listCredentialRefs(p(req)) }),
    // Write-only: the body's value goes to OpenBao and nowhere else (never echoed, logged or audited).
    putDataCredential: async (req, reply: FastifyReply) => {
      await svc().putCredential(p(req), params(req).ref!, (req.body as { value?: unknown }).value);
      return reply.status(204).send();
    },
    listDataSources: async (req) => (await svc().listSources(p(req))).map(sourceDto),
    registerDataSource: async (req, reply: FastifyReply) => reply.status(201).send(sourceDto(await svc().registerSource(p(req), req.body as never))),
    deleteDataSource: async (req, reply: FastifyReply) => {
      await svc().deleteSource(p(req), params(req).sourceId!);
      return reply.status(204).send();
    },
    refreshDataSource: async (req) => sourceDto(await svc().refreshSource(p(req), params(req).sourceId!)),
    listDataPlugins: async (req) => svc().listPlugins(p(req)),
    getDataPlugin: async (req) => svc().getPlugin(p(req), params(req).installId!),
    putDataPluginBindings: async (req) => svc().putBindings(p(req), params(req).installId!, (req.body as { bindings: never[] }).bindings),
    confirmDataTool: async (req) => svc().confirmTool(p(req), params(req).installId!, params(req).server!, params(req).tool!, req.body as never),
    restartDataPlugin: async (req, reply: FastifyReply) => {
      await svc().restart(p(req), params(req).installId!);
      return reply.status(202).send();
    },
    putDataPluginSpaceRoles: async (req) => svc().putSpaceRoles(p(req), params(req).spaceId!, params(req).installId!, req.body as never),
    getSessionDataEvidence: async (req) => {
      const q = req.query as { toolCallId?: string };
      return svc().evidence(p(req), params(req).sessionId!, q.toolCallId);
    },
  };
}
