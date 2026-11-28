// Spec 056 package D: evaluation sets, runs and feedback (docs/04-api/openapi/evaluation.yaml). Types come from the
// generated contract; imported by path until the contracts index exports them (integration step of spec 056).
import type { components } from '../../../../packages/contracts/src/generated/evaluation.ts';
import { request } from './client.ts';

type S = components['schemas'];
export type EvalSet = S['EvalSet'];
export type EvalCase = S['EvalCase'];
export type EvalCaseInput = S['EvalCaseInput'];
export type EvalSetDetail = S['EvalSetDetail'];
export type EvalRun = S['EvalRun'];
export type EvalResult = S['EvalResult'];
export type EvalRunDetail = S['EvalRunDetail'];
export type Feedback = S['Feedback'];
export type FeedbackReviewRow = S['FeedbackReviewRow'];
export type Rating = S['Rating'];
export type Purpose = S['Purpose'];

const enc = encodeURIComponent;

export const evaluationApi = {
  sets: (spaceId: string) => request<{ sets: EvalSet[] }>('GET', `/api/admin/spaces/${enc(spaceId)}/eval-sets`).then((r) => r.sets),
  createSet: (spaceId: string, body: { name: string; cases: EvalCaseInput[] }) => request<EvalSetDetail>('POST', `/api/admin/spaces/${enc(spaceId)}/eval-sets`, body),
  set: (setId: string) => request<EvalSetDetail>('GET', `/api/admin/eval-sets/${enc(setId)}`),
  updateSet: (setId: string, body: { name: string; cases: EvalCaseInput[] }) => request<EvalSetDetail>('PUT', `/api/admin/eval-sets/${enc(setId)}`, body),
  deleteSet: (setId: string) => request<void>('DELETE', `/api/admin/eval-sets/${enc(setId)}`),
  runs: (setId: string) => request<{ runs: EvalRun[] }>('GET', `/api/admin/eval-sets/${enc(setId)}/runs`).then((r) => r.runs),
  startRun: (setId: string, body: { preset?: string; purpose?: Purpose } = {}) => request<EvalRun>('POST', `/api/admin/eval-sets/${enc(setId)}/runs`, body),
  run: (runId: string) => request<EvalRunDetail>('GET', `/api/admin/eval-runs/${enc(runId)}`),
  sessionFeedback: (sessionId: string) => request<{ feedback: Feedback[] }>('GET', `/api/sessions/${enc(sessionId)}/feedback`).then((r) => r.feedback),
  putFeedback: (sessionId: string, seq: number, rating: Rating, comment?: string | null) => request<Feedback>('PUT', `/api/sessions/${enc(sessionId)}/feedback/${seq}`, { rating, ...(comment === undefined ? {} : { comment }) }),
  deleteFeedback: (sessionId: string, seq: number) => request<void>('DELETE', `/api/sessions/${enc(sessionId)}/feedback/${seq}`),
  review: (filter: { spaceId?: string; rating?: Rating } = {}) => {
    const q = new URLSearchParams(Object.entries(filter).filter((e): e is [string, string] => e[1] !== undefined)).toString();
    return request<{ feedback: FeedbackReviewRow[] }>('GET', `/api/admin/feedback${q === '' ? '' : `?${q}`}`).then((r) => r.feedback);
  },
};

export const feedbackKey = (sessionId: string) => ['session-feedback', sessionId];

/** Failure reason codes as shown in the console. */
export function reasonText(code: string, c?: Pick<EvalCase, 'mustInclude' | 'mustNotInclude'>): string {
  const [kind, index] = code.split(':');
  const i = Number(index);
  switch (kind) {
    case 'must-include':
      return `缺少"${c?.mustInclude[i] ?? `第 ${i + 1} 条必须包含`}"`;
    case 'must-not-include':
      return `出现了"${c?.mustNotInclude[i] ?? `第 ${i + 1} 条不得包含`}"`;
    case 'regex':
      return '不匹配正则';
    case 'no-reply':
      return '没有回复';
    case 'timeout':
      return '超时（120 秒）';
    case 'turn-failed':
      return '本轮处理失败';
    case 'session-ended':
      return '会话中断';
    case 'session-failed':
      return '会话未能创建';
    default:
      return code;
  }
}
