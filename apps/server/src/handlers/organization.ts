// Spec 057 P0 (docs/04-api/openapi/organization.yaml): org units, member profiles, space placement, the team-space switch
// and member-created team spaces. Transport only: TenancyService / OrganizationService decide; the principal always comes
// from the session.
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OrgUnitInput, SpaceKind } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';
import { spaceDto } from './admin.ts';
import { memberDto } from './auth.ts';

const p = (req: FastifyRequest) => requireCtx(req).principal;
type UnitBody = { parentId: string | null; kind: OrgUnitInput['kind']; name: string; code?: string | null; sortOrder?: number };
const unitInput = (b: UnitBody): OrgUnitInput => ({ parentId: b.parentId, kind: b.kind, name: b.name, code: b.code ?? null, sortOrder: b.sortOrder ?? 0 });
const unitDto = (u: { id: string; parentId: string | null; kind: string; name: string; code: string | null; sortOrder: number }) => ({ id: u.id, parentId: u.parentId, kind: u.kind, name: u.name, code: u.code, sortOrder: u.sortOrder });

export function organizationHandlers(deps: Pick<ServerDeps, 'tenancy'>): Record<string, Handler> {
  const org = () => deps.tenancy.org;
  return {
    listOrgUnits: async (req) => (await org().listUnits(p(req))).map(unitDto),
    async createOrgUnit(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(201).send(unitDto(await org().createUnit(p(req), unitInput(req.body as UnitBody))));
    },
    updateOrgUnit: async (req) => unitDto(await org().updateUnit(p(req), (req.params as { unitId: string }).unitId, unitInput(req.body as UnitBody))),
    async deleteOrgUnit(req: FastifyRequest, reply: FastifyReply) {
      await org().deleteUnit(p(req), (req.params as { unitId: string }).unitId);
      return reply.status(204).send();
    },
    setMemberProfile: async (req) => memberDto(await org().setMemberProfile(p(req), (req.params as { memberId: string }).memberId, req.body as { orgUnitId: string | null; title: string | null })),
    setSpacePlacement: async (req) => {
      const b = req.body as { name: string; kind: SpaceKind; parentId: string | null; orgUnitId: string | null };
      return spaceDto(await deps.tenancy.setSpacePlacement(p(req), (req.params as { spaceId: string }).spaceId, b));
    },
    getTeamSpacesSetting: async (req) => ({ allowed: await org().teamSpacesSetting(p(req)) }),
    setTeamSpacesSetting: async (req) => ({ allowed: await org().setTeamSpacesSetting(p(req), (req.body as { allowed: boolean }).allowed) }),
    async createTeamSpace(req: FastifyRequest, reply: FastifyReply) {
      const b = req.body as { name: string; parentId?: string | null };
      return reply.status(201).send(spaceDto(await org().createTeamSpace(p(req), { name: b.name, parentId: b.parentId ?? null })));
    },
  };
}
