// Spec 056 package D: the artifact center (docs/04-api/openapi/artifacts.yaml). Transport only: ArtifactService decides.
// "沉淀为产物" takes (session, turn, title, scope) only — the content comes from the session's stored events on the server.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '@guling/core';
import type { ArtifactRecord, ArtifactScope, ArtifactService, ArtifactStatus, ArtifactSummary } from '../../../../packages/core/src/artifacts/index.ts';
import { requireCtx } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** The part of the server's dependencies these routes use (ServerDeps field `artifacts`). */
export interface ArtifactHandlerDeps {
  artifacts?: ArtifactService;
}

const p = (req: FastifyRequest) => requireCtx(req).principal;
const iso = (d: Date | null) => (d === null ? null : d.toISOString());

const summary = (a: ArtifactSummary & { canReview?: boolean }) => ({
  id: a.id,
  spaceId: a.spaceId,
  authorId: a.authorId,
  ...(a.authorLogin === undefined ? {} : { authorLogin: a.authorLogin }),
  ...(a.authorName === undefined ? {} : { authorName: a.authorName }),
  title: a.title,
  scope: a.scope,
  status: a.status,
  sourceSessionId: a.sourceSessionId,
  sourceSeq: a.sourceSeq,
  model: a.model,
  reviewNote: a.reviewNote,
  createdAt: iso(a.createdAt),
  updatedAt: iso(a.updatedAt),
  submittedAt: iso(a.submittedAt),
  decidedAt: iso(a.decidedAt),
  ...(a.canReview === undefined ? {} : { canReview: a.canReview }),
});
const id = (req: FastifyRequest) => (req.params as { artifactId: string }).artifactId;
const full = (a: ArtifactRecord & { canReview?: boolean }) => ({ ...summary(a), content: a.content });

export function artifactHandlers(deps: ArtifactHandlerDeps): Record<string, Handler> {
  const svc = () => {
    if (deps.artifacts === undefined) throw new DomainError('unavailable', '产物中心暂不可用，请稍后再试', { publicCode: 'artifacts-unavailable' });
    return deps.artifacts;
  };
  return {
    listArtifacts: async (req) => ({ artifacts: (await svc().list(p(req), (req.query as { view?: 'mine' | 'published' }).view ?? 'published')).map(summary) }),
    async createArtifact(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { sessionId: string; seq: number; title: string; scope: ArtifactScope };
      // Only the documented fields reach the service (the schema refuses any other, a `content` field included).
      return reply.status(201).send(full(await svc().create(p(req), { sessionId: body.sessionId, seq: body.seq, title: body.title, scope: body.scope })));
    },
    getArtifact: async (req) => full(await svc().get(p(req), id(req))),
    submitArtifact: async (req) => full(await svc().submit(p(req), id(req))),
    approveArtifact: async (req) => full(await svc().approve(p(req), id(req))),
    rejectArtifact: async (req) => full(await svc().reject(p(req), id(req), (req.body as { note?: string } | undefined)?.note)),
    withdrawArtifact: async (req) => full(await svc().withdraw(p(req), id(req))),
    listArtifactReviews: async (req) => {
      const q = req.query as { status?: ArtifactStatus; spaceId?: string };
      return { artifacts: (await svc().review(p(req), { ...(q.status === undefined ? {} : { status: q.status }), ...(q.spaceId === undefined ? {} : { spaceId: q.spaceId }) })).map(summary) };
    },
  };
}
