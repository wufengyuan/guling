import type { FastifyRequest } from 'fastify';
import { APPROVAL_STATUSES, DomainError, sensitiveHintOf, type ApprovalRecord, type ApprovalStatus } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

export const approvalDto = (a: ApprovalRecord) => ({
  id: a.id,
  sessionId: a.sessionId,
  spaceId: a.spaceId,
  kind: a.kind,
  title: a.title,
  question: a.question,
  options: a.options,
  sensitiveHint: sensitiveHintOf(a.question, a.options),
  status: a.status,
  answer: a.answer,
  createdAt: a.createdAt.toISOString(),
  expiresAt: a.expiresAt.toISOString(),
  decidedAt: a.decidedAt?.toISOString() ?? null,
  ...(a.agent !== undefined ? { agent: a.agent } : {}),
  // Spec 040 AC10: a native permission request reported by the instance (the card says so).
  ...(a.kind === 'kernel-permission' ? { reportedBy: 'instance' as const, toolName: a.title } : {}),
});

export function approvalHandlers(deps: ServerDeps): Record<string, Handler> {
  return {
    listApprovals: async (req: FastifyRequest) => {
      const status = (req.query as { status?: string }).status ?? 'pending';
      if (!APPROVAL_STATUSES.includes(status as ApprovalStatus)) throw new DomainError('invalid', '状态不正确');
      return (await deps.approvals.list(requireCtx(req).principal, status as ApprovalStatus)).map(approvalDto);
    },
    decideApproval: async (req: FastifyRequest) => {
      const body = req.body as { action: 'answer' | 'reject' | 'approve' | 'allow-once'; text?: string; attestation?: 'verified-in-source-system' };
      return approvalDto(await deps.approvals.decide(requireCtx(req).principal, (req.params as { approvalId: string }).approvalId, body));
    },
  };
}
