// Spec 056 package A: the console's governance overview (console-governance.yaml). Transport only:
// ConsoleGovernanceService authorises (before any lookup), composes and fails closed. Responses are serialised with the
// document's schemas (`additionalProperties: false`), so no key outside them leaves.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, type ApprovalOverviewStatus, type ConsoleGovernanceService } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const p = (req: FastifyRequest) => requireCtx(req).principal;
const send = async (reply: FastifyReply, body: Promise<unknown>) => reply.header('cache-control', 'no-store').send(await body);

export function consoleGovernanceHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = (): ConsoleGovernanceService => {
    if (deps.governance === undefined) throw new DomainError('unavailable', '治理信息暂时读取失败，请稍后再试', { publicCode: 'governance-unavailable' });
    return deps.governance;
  };
  return {
    getAccessPolicy: async (req, reply) => send(reply, svc().accessPolicy(p(req))),
    getPluginPermissions: async (req, reply) => send(reply, svc().pluginPermissions(p(req), (req.query as { spaceId: string }).spaceId)),
    listApprovalsOverview: async (req, reply) => {
      const q = req.query as { status?: ApprovalOverviewStatus; spaceId?: string };
      return send(reply, svc().approvals(p(req), { ...(q.status === undefined ? {} : { status: q.status }), ...(q.spaceId === undefined ? {} : { spaceId: q.spaceId }) }));
    },
    getRuntimeOverview: async (req, reply) => send(reply, svc().runtime(p(req))),
    getSpaceKernelProfile: async (req, reply) => send(reply, svc().kernelProfile(p(req), (req.params as { spaceId: string }).spaceId)),
  };
}
