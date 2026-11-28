// Spec 056 package D: evaluation sets, runs and feedback (docs/04-api/openapi/evaluation.yaml). Transport only: the
// services decide who may do what. Records are mapped field by field (no tenant id or stray field reaches a response).
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError } from '@guling/core';
import type { EvalCase, EvalRunRecord, EvalSetRecord, EvaluationService, FeedbackService, FeedbackView, Rating } from '../../../../packages/core/src/evaluation/index.ts';
import { requireCtx } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** The part of the server's dependencies these routes use (ServerDeps fields `evaluation` / `feedback`). */
export interface EvaluationHandlerDeps {
  evaluation?: EvaluationService;
  feedback?: FeedbackService;
}

const p = (req: FastifyRequest) => requireCtx(req).principal;
const iso = (d: Date | null) => (d === null ? null : d.toISOString());

const setView = (s: EvalSetRecord) => ({ id: s.id, spaceId: s.spaceId, name: s.name, createdBy: s.createdBy, createdAt: iso(s.createdAt), updatedAt: iso(s.updatedAt), caseCount: s.caseCount });
const caseView = (c: EvalCase) => ({ id: c.id, position: c.position, prompt: c.prompt, mustInclude: c.mustInclude, mustNotInclude: c.mustNotInclude, regex: c.regex });
const detail = (d: { set: EvalSetRecord; cases: EvalCase[] }) => ({ set: setView(d.set), cases: d.cases.map(caseView) });
export const runView = (r: EvalRunRecord) => ({
  id: r.id,
  setId: r.setId,
  spaceId: r.spaceId,
  startedBy: r.startedBy,
  targetPreset: r.targetPreset,
  purpose: r.purpose,
  model: r.model,
  status: r.status,
  total: r.total,
  done: r.done,
  passed: r.passed,
  failureCode: r.failureCode,
  startedAt: iso(r.startedAt),
  finishedAt: iso(r.finishedAt),
});
const setId = (req: FastifyRequest) => (req.params as { setId: string }).setId;
const sessionSeq = (req: FastifyRequest) => {
  const params = req.params as { sessionId: string; seq: number };
  return { sessionId: params.sessionId, seq: Number(params.seq) };
};
const feedbackView = (f: FeedbackView) => ({ seq: f.seq, rating: f.rating, comment: f.comment, updatedAt: iso(f.updatedAt) });

export function evaluationHandlers(deps: EvaluationHandlerDeps): Record<string, Handler> {
  const evaluation = () => {
    if (deps.evaluation === undefined) throw new DomainError('unavailable', '评测暂不可用，请稍后再试', { publicCode: 'evaluation-unavailable' });
    return deps.evaluation;
  };
  const feedback = () => {
    if (deps.feedback === undefined) throw new DomainError('unavailable', '反馈暂不可用，请稍后再试', { publicCode: 'evaluation-unavailable' });
    return deps.feedback;
  };
  return {
    listEvalSets: async (req) => ({ sets: (await evaluation().listSets(p(req), (req.params as { spaceId: string }).spaceId)).map(setView) }),
    async createEvalSet(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { name: string; cases: Parameters<EvaluationService['createSet']>[2]['cases'] };
      return reply.status(201).send(detail(await evaluation().createSet(p(req), (req.params as { spaceId: string }).spaceId, body)));
    },
    getEvalSet: async (req) => detail(await evaluation().getSet(p(req), setId(req))),
    updateEvalSet: async (req) => detail(await evaluation().updateSet(p(req), setId(req), req.body as Parameters<EvaluationService['updateSet']>[2])),
    async deleteEvalSet(req: FastifyRequest, reply: FastifyReply) {
      await evaluation().deleteSet(p(req), setId(req));
      return reply.status(204).send();
    },
    listEvalRuns: async (req) => ({ runs: (await evaluation().listRuns(p(req), setId(req))).map(runView) }),
    async startEvalRun(req: FastifyRequest, reply: FastifyReply) {
      return reply.status(202).send(runView(await evaluation().startRun(p(req), setId(req), req.body as Parameters<EvaluationService['startRun']>[2])));
    },
    getEvalRun: async (req) => {
      const v = await evaluation().getRun(p(req), (req.params as { runId: string }).runId);
      return {
        run: runView(v.run),
        results: v.results.map((r) => ({
          caseId: r.caseId,
          position: r.position,
          ...(r.prompt === undefined ? {} : { prompt: r.prompt }),
          passed: r.passed,
          reasons: r.reasons,
          replyExcerpt: r.replyExcerpt,
          sessionId: r.sessionId,
          durationMs: r.durationMs,
          change: r.change,
        })),
        previousRunId: v.previousRunId,
        newFailures: v.newFailures,
        newPasses: v.newPasses,
      };
    },
    listSessionFeedback: async (req) => ({ feedback: (await feedback().listMine(p(req), (req.params as { sessionId: string }).sessionId)).map(feedbackView) }),
    putSessionFeedback: async (req) => {
      const { sessionId, seq } = sessionSeq(req);
      return feedbackView(await feedback().put(p(req), sessionId, seq, req.body as { rating: Rating; comment?: string | null }));
    },
    async deleteSessionFeedback(req: FastifyRequest, reply: FastifyReply) {
      const { sessionId, seq } = sessionSeq(req);
      await feedback().remove(p(req), sessionId, seq);
      return reply.status(204).send();
    },
    listFeedbackReview: async (req) => {
      const q = req.query as { spaceId?: string; rating?: Rating };
      const rows = await feedback().review(p(req), { ...(q.spaceId === undefined ? {} : { spaceId: q.spaceId }), ...(q.rating === undefined ? {} : { rating: q.rating }) });
      return { feedback: rows.map((r) => ({ ...r, updatedAt: iso(r.updatedAt) })) };
    },
  };
}
