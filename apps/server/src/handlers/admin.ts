import type { FastifyReply, FastifyRequest } from 'fastify';
import { spaceKindOf, type Space, type SpaceKind, type Status } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';
import { memberDto } from './auth.ts';

export const spaceDto = (s: Space) => ({
  id: s.id,
  name: s.name,
  status: s.status,
  configRevision: s.configRevision,
  ...(s.kernelVersion ? { kernelVersion: s.kernelVersion } : {}),
  // Spec 057: kind, parent, bound org unit and creator.
  kind: spaceKindOf(s),
  parentId: s.parentId ?? null,
  orgUnitId: s.orgUnitId ?? null,
  createdBy: s.createdBy ?? null,
});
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
    setMemberSso: async (req) => memberDto(await t.setMemberSso(requireCtx(req).principal, (req.params as Params).memberId, (req.body as { enabled: boolean }).enabled)),
    setMemberTenantRoles: async (req) => memberDto(await t.setMemberTenantRoles(requireCtx(req).principal, (req.params as Params).memberId, (req.body as { tenantRoles: string[] }).tenantRoles)),
    listSpaces: async (req) => (await t.listSpaces(requireCtx(req).principal)).map(spaceDto),
    async createSpace(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { name: string; kind?: SpaceKind; parentId?: string | null; orgUnitId?: string | null };
      // Spec 057: a placement only when the console sent one; without it the space is general as before.
      const placement = body.kind === undefined && body.parentId === undefined && body.orgUnitId === undefined ? undefined : { kind: body.kind ?? 'general', parentId: body.parentId ?? null, orgUnitId: body.orgUnitId ?? null };
      return reply.status(201).send(spaceDto(await t.createSpace(requireCtx(req).principal, body.name, placement)));
    },
    setSpaceStatus: async (req) => {
      const { principal } = requireCtx(req);
      const space = await t.setSpaceStatus(principal, (req.params as Params).spaceId, (req.body as { status: Status }).status);
      // A suspended space no longer maps to a route: its instances drain (spec 003 AC8); the sweeper closes its sessions.
      await deps.runtime.reconcileTenantRoutes(principal.tenantId);
      return spaceDto(space);
    },
    listSpaceMembers: async (req) => t.listSpaceMembers(requireCtx(req).principal, (req.params as Params).spaceId),
    async restartInstance(req: FastifyRequest, reply: FastifyReply) {
      const { principal } = requireCtx(req);
      await deps.sessions.restartInstance(principal, (req.params as Params).instanceId);
      return reply.status(204).send();
    },
    setSpaceKernel: async (req) => {
      const { principal } = requireCtx(req);
      // null: back to following the production version (only a pinned version is checked against the registry).
      const version = (req.body as { kernelVersion: string | null }).kernelVersion;
      if (version !== null) deps.sessions.assertKernelVersion(principal, version);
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
