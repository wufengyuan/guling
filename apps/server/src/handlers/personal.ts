// Personal instance endpoints (spec 039 AC11, AC16): the tenant administrator's instance list (with the quota summary),
// stop and settings; a member's own instances and restart.
import type { FastifyReply, FastifyRequest } from 'fastify';
import { auditOrAlert, authorize, DomainError, type InstanceRecord } from '@guling/core';
import { Readable } from 'node:stream';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

type Params = { instanceId: string };
type Settings = { tenantMax: number | null; memberMax: number; idleMinutes: number; diskQuotaMiB: number | null; platformReviewTrialMembers?: string[] };

const sharedDto = (i: InstanceRecord) => ({
  id: i.id, kernelVersion: i.kernelVersion, dialect: i.dialect, status: i.status, activeSessions: i.activeSessions, trial: i.trial === true,
  instanceClass: (i.instanceClass ?? (i.trial === true ? 'trial' : 'space')) as 'space' | 'trial' | 'executor',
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
    return Promise.all((await p.store.list(tenantId, memberId)).map(async (r) => {
      // Spec 040: capability policy, profile generation, preparation progress, pending rebuild, last rebuild / preparation.
      const last = await p.lastPreparation?.(tenantId, r.id).catch(() => undefined);
      const progress = deps.runtime.pool.preparationOf(r.id);
      return {
        id: r.id, kernelVersion: r.kernelVersion, dialect: live.get(r.id)?.dialect ?? '', status: r.status as InstanceRecord['status'], activeSessions: r.activeSessions, trial: false, instanceClass: r.instanceClass === 'authoring' ? ('authoring' as const) : ('personal' as const),
        memberId: r.memberId, spaceId: r.spaceId, purpose: r.purpose as 'clinical' | 'qc_audit' | 'research', compositionHash: r.compositionHash, pendingComposition: r.pendingComposition, domainOnly: r.domainOnly,
        memoryBytes: usage.get(r.id)?.memoryCurrentBytes ?? null, dataUsedBytes: usage.get(r.id)?.dataUsedBytes ?? null, hostId: r.hostId, dataRetained: r.dataRetained, startedAt: r.startedAt.toISOString(),
        capabilityPolicy: (r.capabilityPolicy ?? 'baseline') as 'baseline' | 'personal' | 'personal-no-local-tools' | 'authoring',
        profileGeneration: r.profileGeneration ?? null,
        preparation: progress === undefined ? null : { phase: progress.phase as 'prepare', step: progress.step, total: progress.total },
        pendingRebuild: (await p.pendingRebuild?.(tenantId, r.id).catch(() => false)) ?? false,
        lastRebuild: last?.rebuilt === true ? { at: last.at.toISOString(), reason: last.rebuildReason as 'executable-left', quarantineDir: last.quarantineDir } : null,
        lastPreparation: last === undefined ? null : { at: last.at.toISOString(), outcome: last.outcome as 'ok', failureCode: last.failureCode, durationMs: last.durationMs },
      };
    }));
  };
  /** Spec 049 security review M1: after a workspace reset the sticky review taint is cleared (a failure keeps it: conservative). */
  const clearTaint = async (tenantId: string, instanceId: string) => {
    await personal().store.clearWorkspaceReviewTaint?.(tenantId, instanceId, 'workspace-reset').catch(() => undefined);
  };
  /** The caller's own personal instance (members) or any instance of the tenant (administrators); others are 404. */
  const ownedInstance = async (tenantId: string, instanceId: string, memberId?: string) => {
    const row = (await personal().store.list(tenantId, memberId)).find((r) => r.id === instanceId);
    if (row === undefined) throw new DomainError('not-found', '实例不存在');
    return row;
  };
  return {
    listInstances: async (req) => {
      const { principal } = requireCtx(req);
      authorize(principal, 'instance.list');
      // Personal and authoring instances are listed once, from the personal store below (with their member and space).
      const shared = (await deps.runtime.pool.list(principal.tenantId)).filter((i) => i.instanceClass !== 'personal' && i.instanceClass !== 'authoring').map(sharedDto);
      const rows = await personalRows(principal.tenantId);
      const settings = deps.runtime.personal === undefined ? undefined : await deps.runtime.personal.store.settings(principal.tenantId);
      const defaults = deps.runtime.personal?.defaults ?? { tenantMax: 8 };
      return {
        instances: [...shared, ...rows],
        personalQuota: {
          // Spec 045 (security review L1): counted in the database, not from the (capped) list.
          running: deps.runtime.personal === undefined ? 0 : await deps.runtime.personal.store.runningCount(principal.tenantId),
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
    // ── Spec 040 AC8: workspace export (member only) and reset (member or tenant administrator) ──
    async exportMyWorkspace(req: FastifyRequest, reply: FastifyReply) {
      const { principal } = requireCtx(req);
      const row = await ownedInstance(principal.tenantId, (req.params as Params).instanceId, principal.memberId);
      // Audit first: no audit, no export (ADR-0016).
      try {
        await deps.audit.record({ type: 'workspace.exported', tenantId: principal.tenantId, actor: principal.memberId, target: row.id, after: { instanceId: row.id, by: 'member' } });
      } catch {
        throw new DomainError('unavailable', '审计暂不可用，请稍后再试', { publicCode: 'audit-unavailable' });
      }
      const stream = await deps.runtime.pool.personalWorkspaceExport(principal.tenantId, row.id, row.hostId);
      return reply.status(200).header('content-type', 'application/x-tar').header('content-disposition', 'attachment; filename="workspace.tar"').send(Readable.fromWeb(stream as never));
    },
    async resetMyWorkspace(req: FastifyRequest, reply: FastifyReply) {
      const { principal } = requireCtx(req);
      const row = await ownedInstance(principal.tenantId, (req.params as Params).instanceId, principal.memberId);
      try {
        await deps.audit.record({ type: 'workspace.reset', tenantId: principal.tenantId, actor: principal.memberId, target: row.id, after: { instanceId: row.id, by: 'member' } });
      } catch {
        throw new DomainError('unavailable', '审计暂不可用，请稍后再试', { publicCode: 'audit-unavailable' });
      }
      await deps.runtime.pool.personalWorkspace(principal.tenantId, row.id, row.hostId, 'reset');
      await clearTaint(principal.tenantId, row.id);
      return reply.status(204).send();
    },
    async resetInstanceWorkspace(req: FastifyRequest, reply: FastifyReply) {
      const { principal } = requireCtx(req);
      authorize(principal, 'instance.restart');
      const row = await ownedInstance(principal.tenantId, (req.params as Params).instanceId);
      try {
        await deps.audit.record({ type: 'workspace.reset', tenantId: principal.tenantId, actor: principal.memberId, target: row.id, after: { instanceId: row.id, by: 'admin', memberId: row.memberId } });
      } catch {
        throw new DomainError('unavailable', '审计暂不可用，请稍后再试', { publicCode: 'audit-unavailable' });
      }
      await deps.runtime.pool.personalWorkspace(principal.tenantId, row.id, row.hostId, 'reset');
      await clearTaint(principal.tenantId, row.id);
      // The member is told through the interrupted sessions' events and the audit trail (the to-do center has no kind for it yet).
      await auditOrAlert(deps.audit, { type: 'workspace.reset-notified', tenantId: principal.tenantId, actor: 'system', target: row.memberId, after: { instanceId: row.id } }, () => undefined);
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
      // Spec 043 review: the tenant authoring cap is not stored yet (AUTHORING_TENANT_MAX applies); refuse it rather than
      // silently dropping a value an admin may rely on (e.g. 0 = no authoring).
      if (Object.hasOwn(body as object, 'authoringInstancesMax')) throw new DomainError('invalid', '创作实例名额暂不支持按租户设置', { publicCode: 'invalid' });
      const store = personal().store;
      const { platformReviewTrialMembers: wanted, ...rest } = body;
      // Spec 049 AC1: the platform review trial list (absent: unchanged). Removals first — protective: committed at once, audited
      // after the commit (retried on failure), the affected authoring instances stopped by the forced reconciliation.
      let added: string[] = [];
      if (wanted !== undefined) {
        if (wanted.length > 50 || new Set(wanted).size !== wanted.length) throw new DomainError('invalid', '平台审核试用名单无效', { publicCode: 'personal-settings-invalid' });
        if (store.grantPlatformReviewTrial === undefined || store.revokePlatformReviewTrial === undefined) throw new DomainError('unavailable', '平台审核试用名单暂不可用', { publicCode: 'personal-unavailable' });
        const current = (await store.settings(principal.tenantId)).platformReviewTrialMembers ?? [];
        let list = [...current];
        let removedAny = false;
        for (const memberId of current.filter((m) => !wanted.includes(m))) {
          if (!(await store.revokePlatformReviewTrial(principal.tenantId, principal.memberId, memberId))) continue;
          removedAny = true;
          const before = list;
          list = list.filter((m) => m !== memberId);
          const event = { type: 'tenant.personal-settings-changed', tenantId: principal.tenantId, actor: principal.memberId, target: principal.tenantId, before: { platformReviewTrialMembers: before }, after: { change: 'platform-review-trial-members', op: 'revoke', member: memberId, platformReviewTrialMembers: list } };
          await (deps.authoring?.service.protect(event) ?? auditOrAlert(deps.audit, event, () => undefined));
        }
        if (removedAny) deps.authoring?.service.onPlatformReviewConsentRevoked();
        added = wanted.filter((m) => !current.includes(m));
      }
      await store.setSettings(principal.tenantId, principal.memberId, rest);
      // Additions — grants: each with its audit row in one transaction (definer); the first failure stops (removals stay).
      for (const memberId of added) await store.grantPlatformReviewTrial!(principal.tenantId, principal.memberId, memberId);
      return store.settings(principal.tenantId);
    },
  };
}
