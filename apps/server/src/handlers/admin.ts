import type { FastifyReply, FastifyRequest } from 'fastify';
import { authorize, type Space, type Status } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';
import { memberDto } from './auth.ts';

const spaceDto = (s: Space) => ({ id: s.id, name: s.name, status: s.status, configRevision: s.configRevision, ...(s.kernelVersion ? { kernelVersion: s.kernelVersion } : {}) });
type Params = { memberId: string; spaceId: string; instanceId: string };

export function adminHandlers(deps: ServerDeps): Record<string, Handler> {
  const t = deps.tenancy;
  return {
    listTenants: async (req) => t.listTenants(requireCtx(req).principal),
    async createTenant(req: FastifyRequest, reply: FastifyReply) {
      const { code, name } = req.body as { code: string; name: string };
      return reply.status(201).send(await t.createTenant(requireCtx(req).principal, code, name));
    },
    listMembers: async (req) => (await t.listMembers(requireCtx(req).principal)).map(memberDto),
    async createMember(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { login: string; displayName: string; password?: string; tenantRoles?: string[] };
      return reply.status(201).send(memberDto(await t.createMember(requireCtx(req).principal, body)));
    },
    setMemberStatus: async (req) => memberDto(await t.setMemberStatus(requireCtx(req).principal, (req.params as Params).memberId, (req.body as { status: Status }).status)),
    setMemberTenantRoles: async (req) => memberDto(await t.setMemberTenantRoles(requireCtx(req).principal, (req.params as Params).memberId, (req.body as { tenantRoles: string[] }).tenantRoles)),
    listSpaces: async (req) => (await t.listSpaces(requireCtx(req).principal)).map(spaceDto),
    async createSpace(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(201).send(spaceDto(await t.createSpace(requireCtx(req).principal, (req.body as { name: string }).name)));
    },
    setSpaceStatus: async (req) => {
      const { principal } = requireCtx(req);
      const space = await t.setSpaceStatus(principal, (req.params as Params).spaceId, (req.body as { status: Status }).status);
      // A suspended space no longer maps to a route: its instances drain (spec 003 AC8); the sweeper closes its sessions.
      await deps.runtime.reconcileTenantRoutes(principal.tenantId);
      return spaceDto(space);
    },
    listSpaceMembers: async (req) => t.listSpaceMembers(requireCtx(req).principal, (req.params as Params).spaceId),
    listInstances: async (req) => {
      const { principal } = requireCtx(req);
      authorize(principal, 'instance.list');
      return (await deps.runtime.pool.list(principal.tenantId)).map((i) => ({ id: i.id, kernelVersion: i.kernelVersion, dialect: i.dialect, status: i.status, activeSessions: i.activeSessions }));
    },
    async restartInstance(req: FastifyRequest, reply: FastifyReply) {
      const { principal } = requireCtx(req);
      authorize(principal, 'instance.restart');
      const { instanceId } = req.params as Params;
      // Restart = drain: new sessions start a fresh instance on demand; this one stops after its last session.
      await deps.runtime.pool.drain(principal.tenantId, instanceId);
      await deps.audit.record({ type: 'instance.restarted', tenantId: principal.tenantId, actor: principal.memberId, target: instanceId });
      return reply.status(204).send();
    },
    setSpaceKernel: async (req) => {
      const { principal } = requireCtx(req);
      const version = (req.body as { kernelVersion: string }).kernelVersion;
      deps.sessions.assertKernelVersion(principal, version);
      const space = await t.setSpaceKernel(principal, (req.params as Params).spaceId, version);
      await deps.runtime.reconcileTenantRoutes(principal.tenantId);
      return spaceDto(space);
    },
    putSpaceMember: async (req) => {
      const { spaceId, memberId } = req.params as Params;
      return t.putSpaceMember(requireCtx(req).principal, spaceId, memberId, (req.body as { roles: string[] }).roles);
    },
  };
}
