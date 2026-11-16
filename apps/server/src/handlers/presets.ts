// Spec 036: Agent factory presets (drafts, review, publication, retirement, the space list for new sessions).
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PresetContent, PresetDraftRecord, PresetRevisionRecord } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** Only the author ever receives this (the service filters by author). */
export const presetDraftDto = (d: PresetDraftRecord) => ({
  id: d.id,
  spaceId: d.spaceId,
  presetId: d.presetId,
  name: d.name,
  content: d.content,
  contentHash: d.contentHash,
  status: d.status,
  reviewNote: d.reviewNote,
  createdAt: d.createdAt.toISOString(),
  updatedAt: d.updatedAt.toISOString(),
  submittedAt: d.submittedAt?.toISOString() ?? null,
});

const revisionDto = (r: PresetRevisionRecord & { toolsNotAllowed?: number }) => ({
  id: r.id,
  presetId: r.presetId,
  name: r.name,
  revision: r.revision,
  status: r.status,
  content: r.content,
  contentHash: r.contentHash,
  approvalFallback: r.approvalFallback,
  publishedAt: r.publishedAt.toISOString(),
  toolsNotAllowed: r.toolsNotAllowed ?? 0,
});

type P = { draftId: string; spaceId: string; presetId: string; revisionId: string };

const p = (req: FastifyRequest) => requireCtx(req).principal;
const params = (req: FastifyRequest) => req.params as P;

export function presetHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = deps.presets;
  return {
    listMyPresetDrafts: async (req) => (await svc.listMyDrafts(p(req), (req.query as { spaceId?: string }).spaceId)).map(presetDraftDto),
    async createPresetDraft(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { spaceId: string; presetId?: string; name?: string; content: PresetContent };
      return reply.status(201).send(presetDraftDto(await svc.createDraft(p(req), body)));
    },
    getPresetDraft: async (req) => presetDraftDto(await svc.getDraft(p(req), params(req).draftId)),
    replacePresetDraft: async (req) => presetDraftDto(await svc.replaceDraft(p(req), params(req).draftId, (req.body as { content: PresetContent }).content)),
    async deletePresetDraft(req: FastifyRequest, reply: FastifyReply) {
      await svc.deleteDraft(p(req), params(req).draftId);
      return reply.status(204).send();
    },
    checkPresetDraft: async (req) => svc.checkDraft(p(req), params(req).draftId),
    submitPresetDraft: async (req) => presetDraftDto(await svc.submit(p(req), params(req).draftId, (req.body as { contentHash: string }).contentHash)),
    withdrawPresetDraft: async (req) => presetDraftDto(await svc.withdraw(p(req), params(req).draftId)),
    listPresetReviews: async (req) => svc.listReviews(p(req), params(req).spaceId),
    getPresetReview: async (req) => svc.getReview(p(req), params(req).spaceId, params(req).draftId),
    approvePresetDraft: async (req) => revisionDto(await svc.approve(p(req), params(req).spaceId, params(req).draftId, (req.body as { contentHash: string }).contentHash)),
    async rejectPresetDraft(req: FastifyRequest, reply: FastifyReply) {
      await svc.reject(p(req), params(req).spaceId, params(req).draftId, (req.body as { note: string }).note);
      return reply.status(204).send();
    },
    listSpacePresets: async (req) => svc.listSpacePresets(p(req), params(req).spaceId),
    listPresetRevisions: async (req) => (await svc.listRevisions(p(req), params(req).spaceId, params(req).presetId)).map(revisionDto),
    getPresetRevision: async (req) => revisionDto(await svc.getRevision(p(req), params(req).spaceId, params(req).presetId, params(req).revisionId)),
    retirePreset: async (req) => {
      const body = req.body as { reason: string; endSessions: boolean };
      return svc.retire(p(req), params(req).spaceId, params(req).presetId, body.reason, body.endSessions);
    },
  };
}
