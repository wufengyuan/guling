// Spec 017 routes: temporary grants, break-glass access and the member-level to-do stream (REQ-TEN-006/007, REQ-APR-001).
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, SPACE_GRANT_STATUSES, type BreakGlassReport, type SpaceGrantStatus, type SpaceGrantView } from '@guling/core';
import { SESSION_COOKIE, requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

export const spaceGrantDto = (g: SpaceGrantView) => ({
  id: g.id,
  spaceId: g.spaceId,
  spaceName: g.spaceName,
  memberId: g.memberId,
  memberLogin: g.memberLogin,
  memberDisplayName: g.memberDisplayName,
  reason: g.reason,
  durationMinutes: g.durationMinutes,
  status: g.status,
  endReason: g.endReason,
  roles: g.roles,
  ...(g.grantableRoles !== undefined ? { grantableRoles: g.grantableRoles } : {}),
  requestedAt: g.requestedAt.toISOString(),
  requestExpiresAt: g.requestExpiresAt.toISOString(),
  decidedAt: iso(g.decidedAt),
  startsAt: iso(g.startsAt),
  expiresAt: iso(g.expiresAt),
  endedAt: iso(g.endedAt),
});

export const breakGlassReportDto = (r: BreakGlassReport) => ({
  id: r.id,
  sessionId: r.sessionId,
  spaceId: r.spaceId,
  spaceName: r.spaceName,
  memberId: r.memberId,
  memberLogin: r.memberLogin,
  memberDisplayName: r.memberDisplayName,
  reason: r.reason,
  reviewNote: r.reviewNote,
  minutes: r.minutes,
  startedAt: r.startedAt.toISOString(),
  expiresAt: r.expiresAt.toISOString(),
  endedAt: iso(r.endedAt),
  endReason: r.endReason,
  active: r.active,
  reviewStatus: r.reviewStatus,
  reviewedBy: r.reviewedBy,
  reviewedAt: iso(r.reviewedAt),
  overdue: r.overdue,
  capSetBySelf: r.capSetBySelf,
  reviewerAuditorSince: iso(r.reviewerAuditorSince),
  reviewerRecentAuditor: r.reviewerRecentAuditor,
  recentCount: r.recentCount,
  limitHits: r.limitHits,
});

const HEARTBEAT_MS = 15_000;
type GrantParams = { grantId: string };
type BreakGlassParams = { breakGlassId: string };
type SessionParams = { sessionId: string };

export function accessHandlers(deps: ServerDeps, heartbeatMs = HEARTBEAT_MS): Record<string, Handler> {
  const { grants, breakGlass, todo } = deps.access;
  return {
    listGrantableSpaces: async (req) => grants.grantableSpaces(requireCtx(req).principal),
    async requestSpaceGrant(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { spaceId: string; reason: string; durationMinutes: number };
      return reply.status(201).send(spaceGrantDto(await grants.request(requireCtx(req).principal, body)));
    },
    listSpaceGrants: async (req) => {
      const q = req.query as { view: 'mine' | 'managed'; status?: string };
      if (q.status !== undefined && !SPACE_GRANT_STATUSES.includes(q.status as SpaceGrantStatus)) throw new DomainError('invalid', '状态不正确');
      return (await grants.list(requireCtx(req).principal, q.view, q.status as SpaceGrantStatus | undefined)).map(spaceGrantDto);
    },
    decideSpaceGrant: async (req) => {
      const body = req.body as { action: 'approve' | 'reject'; roles?: string[] };
      return spaceGrantDto(await grants.decide(requireCtx(req).principal, (req.params as GrantParams).grantId, body));
    },
    async revokeSpaceGrant(req: FastifyRequest, reply: FastifyReply) {
      await grants.revoke(requireCtx(req).principal, (req.params as GrantParams).grantId);
      return reply.status(204).send();
    },
    async startBreakGlass(req: FastifyRequest, reply: FastifyReply) {
      const r = await breakGlass.start(requireCtx(req).principal, (req.params as SessionParams).sessionId, req.body as { reason: string; minutes: number });
      return reply.status(201).send({ id: r.id, sessionId: r.sessionId, expiresAt: r.expiresAt.toISOString() });
    },
    async endBreakGlass(req: FastifyRequest, reply: FastifyReply) {
      await breakGlass.end(requireCtx(req).principal, (req.params as SessionParams).sessionId);
      return reply.status(204).send();
    },
    listBreakGlass: async (req) => {
      const q = req.query as { review?: 'pending' | 'all'; spaceId?: string; before?: string; limit?: number };
      const before = q.before === undefined ? undefined : new Date(q.before);
      if (before !== undefined && Number.isNaN(before.getTime())) throw new DomainError('invalid', '时间格式不正确');
      return (await breakGlass.list(requireCtx(req).principal, { ...(q.review ? { review: q.review } : {}), ...(q.spaceId ? { spaceId: q.spaceId } : {}), ...(before ? { before } : {}), ...(q.limit ? { limit: q.limit } : {}) })).map(breakGlassReportDto);
    },
    getBreakGlassAudit: async (req) => breakGlass.sessionAudit(requireCtx(req).principal, (req.params as BreakGlassParams).breakGlassId),
    reviewBreakGlass: async (req) => {
      const body = req.body as { outcome: 'appropriate' | 'inappropriate'; note?: string };
      return breakGlassReportDto(await breakGlass.review(requireCtx(req).principal, (req.params as BreakGlassParams).breakGlassId, body));
    },

    /**
     * SSE (spec 017 AC17): signals only (`todo.changed` with `kind`). Every heartbeat re-checks the web session and the
     * member; anything doubtful ends the stream. A member keeps at most 5 streams (the oldest is closed).
     */
    async streamTodoEvents(req: FastifyRequest, reply: FastifyReply) {
      const { principal, session } = requireCtx(req);
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      let ended = false;
      let unsubscribe: (() => void) | undefined;
      const end = () => {
        if (ended) return;
        ended = true;
        clearInterval(heartbeat);
        unsubscribe?.();
        res.end();
      };
      const stillAllowed = async (): Promise<boolean> => {
        const web = await deps.webSessions.authenticate(req.cookies[SESSION_COOKIE], { touch: false });
        if (web === undefined || web.tenantId !== session.tenantId || web.memberId !== session.memberId) return false;
        await deps.tenancy.principal(web.tenantId, web.memberId); // throws for a disabled member
        return true;
      };
      const heartbeat = setInterval(() => {
        void stillAllowed().then((ok) => {
          if (ended) return;
          if (ok) res.write(': ping\n\n');
          else end();
        }, end);
      }, heartbeatMs);
      unsubscribe = todo.subscribe(
        principal.tenantId,
        principal.memberId,
        (kind) => {
          if (!ended) res.write(`event: todo.changed\ndata: ${JSON.stringify({ kind })}\n\n`);
        },
        end,
      );
      req.raw.on('close', end);
      res.write(': connected\n\n');
    },
  };
}
