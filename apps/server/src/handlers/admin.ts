import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Space, Status } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';
import { memberDto } from './auth.ts';

const spaceDto = (s: Space) => ({ id: s.id, name: s.name, status: s.status, configRevision: s.configRevision });
type Params = { memberId: string; spaceId: string };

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
    setSpaceStatus: async (req) => spaceDto(await t.setSpaceStatus(requireCtx(req).principal, (req.params as Params).spaceId, (req.body as { status: Status }).status)),
    listSpaceMembers: async (req) => t.listSpaceMembers(requireCtx(req).principal, (req.params as Params).spaceId),
    putSpaceMember: async (req) => {
      const { spaceId, memberId } = req.params as Params;
      return t.putSpaceMember(requireCtx(req).principal, spaceId, memberId, (req.body as { roles: string[] }).roles);
    },
  };
}
