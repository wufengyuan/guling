// Spec 043: authoring routes (authoring.yaml). Transport only: the authoring service and the market service of the
// composition root do the work. Without them every operation is refused with 503 `authoring-unavailable` (fail closed).
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type DraftView, type ExportedPackage } from '@guling/core';
import type { AuthoringApi } from '../authoring-api.ts';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const unavailable = () => new DomainError('unavailable', '创作功能暂不可用，请稍后再试', { publicCode: 'authoring-unavailable' });
const LABEL = '创作（仅你可见）';
const p = (req: FastifyRequest) => requireCtx(req).principal;
const params = (req: FastifyRequest) => req.params as Record<string, string>;

/** Findings: rule, location and count only (path hits are placeholders already); never any matched text. */
function findingsDto(list: unknown[]): { location: string; rule: string; count: number }[] {
  return list.flatMap((f) => {
    const x = f as { path?: unknown; rule?: unknown; count?: unknown };
    return typeof x.rule === 'string' && typeof x.count === 'number' && x.count >= 1 ? [{ location: typeof x.path === 'string' ? x.path : '<redacted-path>', rule: x.rule, count: x.count }] : [];
  });
}

export function draftDto(d: DraftView): Record<string, unknown> {
  const rejected = d.state === 'rejected' || d.state === 'discarded';
  return {
    id: d.id,
    purpose: d.purpose,
    state: d.state,
    phase: d.state === 'packing' ? 'pack' : d.state === 'scanning' ? 'scan' : 'done',
    path: d.sourcePath,
    ...(d.rootName === null || rejected ? {} : { rootName: d.rootName }),
    ...(d.rootVersion === null || rejected ? {} : { rootVersion: d.rootVersion }),
    ...(d.sha256 === null ? {} : { sha256: d.sha256 }),
    ...(d.bytes === null ? {} : { bytes: d.bytes }),
    codes: d.codes,
    details: d.details.slice(0, 200),
    findings: findingsDto(d.findings),
    ...(rejected || d.skills === null ? {} : { skills: d.skills.map((s) => ({ name: s.name, description: s.description })) }),
    ...(rejected || d.hints === null ? {} : { hints: d.hints.filter((h): h is string => typeof h === 'string') }),
    ...(rejected || d.observedRows === null ? {} : { observedRows: d.observedRows }),
    ...(d.versionId === null ? {} : { versionId: d.versionId }),
    createdAt: d.createdAt.toISOString(),
  };
}

/** "导出插件包": the stored npm tarball as an attachment (no-store; the file name is the `npm pack` name). */
function sendPackage(reply: FastifyReply, pkg: ExportedPackage) {
  return reply
    .status(200)
    .header('content-type', 'application/gzip')
    .header('content-disposition', `attachment; filename="${pkg.fileName}"`)
    .header('cache-control', 'no-store')
    .header('x-guling-package-integrity', pkg.integrity)
    .send(pkg.bytes);
}

export function authoringHandlers(deps: ServerDeps): Record<string, Handler> {
  const api = (): AuthoringApi => {
    if (deps.authoring === undefined) throw unavailable();
    return deps.authoring;
  };
  return {
    createAuthoringSession: async (req, reply: FastifyReply) => {
      const { spaceId } = req.body as { spaceId: string };
      const s = await api().service.createSession(p(req), spaceId);
      return reply.status(201).send({ sessionId: s.sessionId, spaceId, kind: 'authoring', label: LABEL, instanceClass: 'authoring', instanceId: s.instanceId, purpose: s.purpose });
    },
    forkInstalledPlugin: async (req, reply) => {
      const fork = api().fork;
      if (fork === undefined) throw unavailable();
      const r = await fork.fork(p(req), req.body as { sessionId: string; packageName: string });
      return reply.status(201).send(r);
    },
    listAuthoringPluginDirs: async (req) => api().service.pluginDirs(p(req), params(req).sessionId!),
    getAuthoringTrials: async (req) => {
      const r = await api().service.trials(p(req), params(req).sessionId!);
      return { trials: r.trials, drafts: r.drafts.map(draftDto), pendingRestart: r.pendingRestart };
    },
    requestAuthoringTrial: async (req, reply) => {
      const body = req.body as { path: string; requestId?: string };
      const d = await api().service.requestTrial(p(req), params(req).sessionId!, body);
      return reply.status(202).send(draftDto(d));
    },
    resetAuthoringInstance: async (req, reply) => {
      await api().service.reset(p(req), params(req).sessionId!, (req.body as { confirm?: unknown }).confirm === true);
      return reply.status(202).send();
    },
    getAuthoringDraft: async (req) => draftDto(await api().service.draft(p(req), params(req).draftId!)),
    exportAuthoringDraftPackage: async (req, reply) => sendPackage(reply, await api().service.exportPackage(p(req), params(req).draftId!)),
    exportAuthoringSubmissionPackage: async (req, reply) => sendPackage(reply, await api().market.authorVersionPackage(p(req), params(req).versionId!)),
    discardAuthoringDraft: async (req, reply) => {
      await api().service.discard(p(req), params(req).draftId!);
      return reply.status(204).send();
    },
    listAuthoringReviewerCandidates: async (req) => {
      const principal = p(req);
      await deps.tenancy.assertCanEnterSpace(principal, String((req.query as { spaceId: string }).spaceId));
      return { candidates: await api().market.reviewerCandidates(principal) };
    },
    listAuthoringSubmissions: async (req) => {
      const principal = p(req);
      const versions = await api().market.authorVersions(principal);
      return {
        submissions: versions.map((v) => ({
          versionId: v.versionId, entryId: v.entryId, title: v.entryTitle, ...(v.version === null ? {} : { version: v.version }), sha256: v.sha256, state: v.state,
          codes: v.rejectCode === null ? [] : [v.rejectCode], reviewerFallback: v.fallbackReview, ...(v.reviewerName === null ? {} : { reviewerName: v.reviewerName }),
          submittedAt: v.createdAt.toISOString(), ...(v.decidedAt === null ? {} : { decidedAt: v.decidedAt.toISOString() }),
        })),
      };
    },
    submitAuthoredPlugin: async (req, reply) => {
      const body = req.body as { sessionId: string; path: string; entry: { title: string; description: string; categories?: string[]; labels?: string[] }; reviewer: string };
      const d = await api().service.submit(p(req), body);
      return reply.status(202).send(draftDto(d));
    },
    getAuthoringSubmission: async (req) => {
      const r = await api().market.authorVersion(p(req), params(req).versionId!);
      const v = r.meta;
      const intake = (r.content?.intake ?? {}) as { findings?: unknown[]; hints?: { kind?: unknown }[] };
      return {
        versionId: v.versionId, entryId: v.entryId, title: v.entryTitle, ...(v.version === null ? {} : { version: v.version }), sha256: v.sha256, state: v.state,
        codes: v.rejectCode === null ? [] : [v.rejectCode], findings: findingsDto(intake.findings ?? []),
        hints: [...new Set((intake.hints ?? []).map((h) => h.kind).filter((k): k is string => typeof k === 'string'))], kernelVersions: r.content?.kernelVersions ?? [],
        reviewerFallback: v.fallbackReview, ...(v.reviewerName === null ? {} : { reviewerName: v.reviewerName }), ...(r.decisionComment === null ? {} : { decisionComment: r.decisionComment }),
        submittedAt: v.createdAt.toISOString(), ...(v.decidedAt === null ? {} : { decidedAt: v.decidedAt.toISOString() }),
      };
    },
    createAuthoringReviewTrial: async (req, reply) => {
      const body = req.body as { spaceId: string; versionId: string; source?: 'tenant' | 'platform' };
      const principal = p(req);
      // Spec 049 AC2: a platform version is judged in the spec's order by the service (the space is step 7).
      if (body.source === 'platform') return reply.status(202).send(await api().service.reviewTrial(principal, body.spaceId, body.versionId, 'platform'));
      await deps.tenancy.assertCanEnterSpace(principal, body.spaceId);
      return reply.status(202).send(await api().service.reviewTrial(principal, body.spaceId, body.versionId));
    },
    deleteAuthoringReviewTrial: async (req, reply) => {
      await api().service.removeReviewTrial(p(req), params(req).trialId!);
      return reply.status(204).send();
    },
  };
}
