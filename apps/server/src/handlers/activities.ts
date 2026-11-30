// Spec 057 P0-3 (docs/04-api/openapi/space-activities.yaml): space activities and group chat, step 1. Transport only:
// ActivityService decides. The principal always comes from the session; a share or a summary takes (session, turn) only —
// the content comes from the session's stored events on the server.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '@guling/core';
import type { ActivityKind, ActivityListItem, ActivityMember, ActivityMessage, ActivityRecord, ActivityService, FavoriteMessage, SpacePerson } from '@guling/core';
import { requireCtx } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** The part of the server's dependencies these routes use (ServerDeps field `activities`). */
export interface ActivityHandlerDeps {
  activities?: ActivityService;
}

const p = (req: FastifyRequest) => requireCtx(req).principal;
const iso = (d: Date | null) => (d === null ? null : d.toISOString());
const activityId = (req: FastifyRequest) => (req.params as { activityId: string }).activityId;
const spaceId = (req: FastifyRequest) => (req.params as { spaceId: string }).spaceId;
const noContent = (reply: FastifyReply) => reply.status(204).send();

export const activityDto = (a: ActivityRecord & Partial<Pick<ActivityListItem, 'myRole' | 'memberCount' | 'favorite'>>) => ({
  id: a.id,
  spaceId: a.spaceId,
  title: a.title,
  kind: a.kind,
  status: a.status,
  leadMemberId: a.leadMemberId,
  secretaryMemberId: a.secretaryMemberId,
  createdBy: a.createdBy,
  createdAt: a.createdAt.toISOString(),
  closedAt: iso(a.closedAt),
  ...(a.myRole === undefined ? {} : { myRole: a.myRole }),
  ...(a.memberCount === undefined ? {} : { memberCount: a.memberCount }),
  ...(a.favorite === undefined ? {} : { favorite: a.favorite }),
});
const personDto = (x: SpacePerson) => ({ memberId: x.memberId, displayName: x.displayName, title: x.title, orgUnitId: x.orgUnitId, orgUnitName: x.orgUnitName, status: x.status });
const memberDto = (m: ActivityMember) => ({ memberId: m.memberId, role: m.role, displayName: m.displayName ?? '', title: m.title ?? null, orgUnitName: m.orgUnitName ?? null, invitedAt: m.invitedAt.toISOString(), joinedAt: iso(m.joinedAt) });
/** Never the source session id: only its owner could open it. */
export const messageDto = (m: ActivityMessage & Partial<Pick<FavoriteMessage, 'activityTitle'>>) => ({
  id: m.id,
  seq: m.seq,
  activityId: m.activityId,
  authorId: m.authorId,
  authorName: m.authorName ?? '',
  kind: m.kind,
  body: m.body,
  createdAt: m.createdAt.toISOString(),
  favorite: m.favorite === true,
  ...(m.activityTitle === undefined ? {} : { activityTitle: m.activityTitle }),
});

export function activityHandlers(deps: ActivityHandlerDeps): Record<string, Handler> {
  const svc = () => {
    if (deps.activities === undefined) throw new DomainError('unavailable', '空间协作暂不可用，请稍后再试', { publicCode: 'activities-unavailable' });
    return deps.activities;
  };
  return {
    listSpacePeople: async (req) => ({ people: (await svc().people(p(req), spaceId(req))).map(personDto) }),
    listActivities: async (req) => ({ activities: (await svc().list(p(req), spaceId(req))).map(activityDto) }),
    async createActivity(req: FastifyRequest, reply: FastifyReply) {
      const b = req.body as { title: string; kind: ActivityKind; leadMemberId: string; secretaryMemberId: string; memberIds?: string[] };
      const a = await svc().create(p(req), spaceId(req), { title: b.title, kind: b.kind, leadMemberId: b.leadMemberId, secretaryMemberId: b.secretaryMemberId, memberIds: b.memberIds ?? [] });
      return reply.status(201).send(activityDto(a));
    },
    listActivityFavorites: async (req) => ({ messages: (await svc().favorites(p(req), spaceId(req))).map(messageDto) }),
    getActivity: async (req) => {
      const r = await svc().get(p(req), activityId(req));
      return { activity: activityDto({ ...r.activity, myRole: r.myRole, memberCount: r.members.length }), members: r.members.map(memberDto) };
    },
    inviteActivityMembers: async (req) => ({ added: await svc().invite(p(req), activityId(req), (req.body as { memberIds: string[] }).memberIds) }),
    closeActivity: async (req) => activityDto(await svc().close(p(req), activityId(req))),
    listActivityMessages: async (req) => ({ messages: (await svc().messages(p(req), activityId(req), (req.query as { after?: number }).after ?? 0)).map(messageDto) }),
    async postActivityMessage(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(201).send(messageDto(await svc().postText(p(req), activityId(req), (req.body as { text: string }).text)));
    },
    async shareToActivity(req: FastifyRequest, reply: FastifyReply) {
      const b = req.body as { sessionId: string; seq: number };
      // Only the documented fields reach the service (the schema refuses any other, a `body` field included).
      return reply.status(201).send(messageDto(await svc().share(p(req), activityId(req), { sessionId: b.sessionId, seq: b.seq })));
    },
    listShareCandidates: async (req) => ({ turns: await svc().shareCandidates(p(req), activityId(req), (req.query as { sessionId: string }).sessionId) }),
    getActivitySummary: async (req) => svc().summary(p(req), activityId(req)),
    async requestActivitySummary(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(202).send(await svc().requestSummary(p(req), activityId(req)));
    },
    async publishActivitySummary(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(201).send(messageDto(await svc().publishSummary(p(req), activityId(req))));
    },
    async favoriteActivity(req: FastifyRequest, reply: FastifyReply) {
      await svc().favorite(p(req), activityId(req), true);
      return noContent(reply);
    },
    async unfavoriteActivity(req: FastifyRequest, reply: FastifyReply) {
      await svc().favorite(p(req), activityId(req), false);
      return noContent(reply);
    },
    async favoriteActivityMessage(req: FastifyRequest, reply: FastifyReply) {
      await svc().favorite(p(req), activityId(req), true, (req.params as { messageId: string }).messageId);
      return noContent(reply);
    },
    async unfavoriteActivityMessage(req: FastifyRequest, reply: FastifyReply) {
      await svc().favorite(p(req), activityId(req), false, (req.params as { messageId: string }).messageId);
      return noContent(reply);
    },
  };
}
