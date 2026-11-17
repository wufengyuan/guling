// Personal instance endpoints (spec 039 AC11, AC16): the tenant administrator's instance list (with the quota summary),
// stop and settings; a member's own instances and restart.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { authorize, DomainError, type InstanceRecord } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

type Params = { instanceId: string };
type Settings = { tenantMax: number | null; memberMax: number; idleMinutes: number; diskQuotaMiB: number | null };

const sharedDto = (i: InstanceRecord) => ({
  id: i.id, kernelVersion: i.kernelVersion, dialect: i.dialect, status: i.status, activeSessions: i.activeSessions, trial: i.trial === true,
  instanceClass: (i.instanceClass ?? (i.trial === true ? 'trial' : 'space')) as 'space' | 'trial' | 'personal',
  memberId: null, spaceId: null, purpose: null, compositionHash: null, pendingComposition: false, domainOnly: false, memoryBytes: null, dataUsedBytes: null, hostId: null, dataRetained: false, startedAt: null,
});

export function personalHandlers(deps: ServerDeps): Record<string, Handler> {
  const personal = () => {
    const p = deps.runtime.personal;
    if (p === undefined) throw new DomainError('unavailable', '个人实例暂不可用，请稍后再试', { publicCode: 'personal-unavailable' });
    return p;
  };
  const personalRows = async (tenantId: string, memberId?: string) => {
    const p = deps.runtime.personal;
    if (p === undefined) return [];
    const live = new Map(deps.runtime.pool.personalLive(tenantId).map((r) => [r.id, r]));
    const usage = await deps.runtime.pool.personalUsage(tenantId);
    return (await p.store.list(tenantId, memberId)).map((r) => ({
      id: r.id, kernelVersion: r.kernelVersion, dialect: live.get(r.id)?.dialect ?? '', status: r.status as InstanceRecord['status'], activeSessions: r.activeSessions, trial: false, instanceClass: 'personal' as const,
      memberId: r.memberId, spaceId: r.spaceId, purpose: r.purpose as 'clinical' | 'qc_audit' | 'research', compositionHash: r.compositionHash, pendingComposition: r.pendingComposition, domainOnly: r.domainOnly,
      memoryBytes: usage.get(r.id)?.memoryCurrentBytes ?? null, dataUsedBytes: usage.get(r.id)?.dataUsedBytes ?? null, hostId: r.hostId, dataRetained: r.dataRetained, startedAt: r.startedAt.toISOString(),
    }));
  };
  return {
    listInstances: async (req) => {
      const { principal } = requireCtx(req);
      authorize(principal, 'instance.list');
      const shared = (await deps.runtime.pool.list(principal.tenantId)).filter((i) => i.instanceClass !== 'personal').map(sharedDto);
      const rows = await personalRows(principal.tenantId);
      const settings = deps.runtime.personal === undefined ? undefined : await deps.runtime.personal.store.settings(principal.tenantId);
      const defaults = deps.runtime.personal?.defaults ?? { tenantMax: 8 };
      return {
        instances: [...shared, ...rows],
        personalQuota: {
          running: rows.filter((r) => ['starting', 'ready', 'draining'].includes(r.status)).length,
          tenantMax: settings?.tenantMax ?? defaults.tenantMax,
          memberMax: settings?.memberMax ?? 3,
          refused: deps.runtime.pool.personalRefusals(principal.tenantId),
        },
      };
    },
    async stopInstance(req: FastifyRequest, reply: FastifyReply) {
      await deps.sessions.stopPersonalInstance(requireCtx(req).principal, (req.params as Params).instanceId);
      return reply.status(204).send();
    },
    listMyInstances: async (req) => {
      const { principal } = requireCtx(req);
      return personalRows(principal.tenantId, principal.memberId);
    },
    async restartMyInstance(req: FastifyRequest, reply: FastifyReply) {
      await deps.sessions.restartPersonal(requireCtx(req).principal, (req.params as Params).instanceId, 'member');
      return reply.status(204).send();
    },
    getTenantPersonalSettings: async (req) => {
      const { principal } = requireCtx(req);
      authorize(principal, 'instance.restart');
      return personal().store.settings(principal.tenantId);
    },
    setTenantPersonalSettings: async (req) => {
      const { principal } = requireCtx(req);
      authorize(principal, 'instance.restart');
      const body = req.body as Settings;
      await personal().store.setSettings(principal.tenantId, principal.memberId, body);
      return personal().store.settings(principal.tenantId);
    },
  };
}
