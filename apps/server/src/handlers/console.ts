// Admin console endpoints (spec 007). Structure is validated by the OpenAPI schemas; semantics live in core.
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { DomainError, authorize, cryptoSuiteInfo, type WorkbenchNav, type ForensicExportRequest, type ModelEntry, type ModelEntryView, type SpaceConfig, type VerifyMode } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

// 2026-11-29: the reply cap in force and whether it was set are required by ModelEntry (internal.yaml).
const modelDto = (m: ModelEntryView) => ({ name: m.name, backend: m.backend, backendModel: m.backendModel, egress: m.egress, keyRef: m.keyRef, maxOutputTokens: m.maxOutputTokens, maxOutputTokensSet: m.maxOutputTokensSet, updatedAt: m.updatedAt.toISOString() });

export function consoleHandlers(deps: ServerDeps): Record<string, Handler> {
  const c = deps.console;
  return {
    getSpaceConfig: async (req) => {
      const { principal } = requireCtx(req);
      const spaceId = (req.params as { spaceId: string }).spaceId;
      const v = await c.getSpaceConfig(principal, spaceId);
      // Spec 040 AC2: with local tools off the console shows how many members' instances carry executable plugins.
      const n = await deps.runtime.personal?.executablePluginMembers?.(principal.tenantId, spaceId).catch(() => undefined);
      return n === undefined ? v : { ...v, executablePluginMembers: n };
    },
    putSpaceConfig: async (req) => c.putSpaceConfig(requireCtx(req).principal, (req.params as { spaceId: string }).spaceId, req.body as { revision: number; config: SpaceConfig }),
    getTenantEgress: async (req) => ({ allowed: await c.getEgress(requireCtx(req).principal) }),
    setTenantEgress: async (req) => ({ allowed: await c.setEgress(requireCtx(req).principal, (req.body as { allowed: boolean }).allowed) }),
    setTenantNavigation: async (req) => {
      if (deps.tenantShell === undefined) throw new DomainError('unavailable', '工作台设置暂时不可用，请稍后再试');
      return deps.tenantShell.setNav(requireCtx(req).principal, (req.body as { workbenchNav: WorkbenchNav }).workbenchNav);
    },
    listModels: async (req) => (await c.listModels(requireCtx(req).principal)).map(modelDto),
    listModelBackends: async (req) => c.listModelBackends(requireCtx(req).principal),
    putModel: async (req) => {
      const body = req.body as { backend: ModelEntry['backend']; backendModel: string; egress: boolean; keyRef?: string | null; confirmEgress?: boolean };
      return modelDto(await c.putModel(requireCtx(req).principal, { name: (req.params as { name: string }).name, backend: body.backend, backendModel: body.backendModel, egress: body.egress, keyRef: body.keyRef ?? null }, body.confirmEgress === true));
    },
    async deleteModel(req: FastifyRequest, reply: FastifyReply) {
      await c.removeModel(requireCtx(req).principal, (req.params as { name: string }).name);
      return reply.status(204).send();
    },
    listKernels: async (req) => {
      authorize(requireCtx(req).principal, 'instance.list');
      return deps.runtime.kernels();
    },
    searchAudit: async (req) => {
      const q = req.query as { type?: string; category?: string; actor?: string; sessionId?: string; from?: string; to?: string; before?: number; limit?: number };
      return c.searchAudit(requireCtx(req).principal, {
        ...(q.type ? { type: q.type } : {}),
        ...(q.category !== undefined ? { category: q.category } : {}),
        ...(q.actor ? { actor: q.actor } : {}),
        ...(q.sessionId ? { sessionId: q.sessionId } : {}),
        ...(q.from ? { from: new Date(q.from) } : {}),
        ...(q.to ? { to: new Date(q.to) } : {}),
        ...(q.before !== undefined ? { before: q.before } : {}),
        ...(q.limit !== undefined ? { limit: q.limit } : {}),
      });
    },
    verifyAudit: async (req) => deps.archive.console.verifyAudit(requireCtx(req).principal, (req.body as { mode?: VerifyMode } | undefined)?.mode ?? 'incremental'),
    getAuditArchive: async (req) => {
      const q = req.query as { before?: number; limit?: number };
      return deps.archive.console.archiveStatus(requireCtx(req).principal, q.before, q.limit ?? 20);
    },
    async exportForensicPackage(req: FastifyRequest, reply: FastifyReply) {
      const pkg = await deps.archive.forensic.export(requireCtx(req).principal, req.body as ForensicExportRequest);
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      reply
        .status(200)
        .header('content-type', 'application/octet-stream')
        .header('content-disposition', `attachment; filename="guling-forensic-${pkg.tenantCode}-${stamp}.glpkg"`)
        .header('x-guling-package-digest', `${pkg.digest.alg}:${pkg.digest.hex}`);
      if (pkg.digest.alg === 'sha256') reply.header('x-guling-package-sha256', pkg.digest.hex);
      return reply.send(pkg.bytes);
    },
    getCryptoSuite: async (req) => cryptoSuiteInfo(requireCtx(req).principal, deps.crypto),
    getTenantRetention: async (req) => deps.archive.console.getRetention(requireCtx(req).principal),
    setTenantRetention: async (req) => deps.archive.console.setRetention(requireCtx(req).principal, (req.body as { sessionRetentionDays: number | null }).sessionRetentionDays),
  };
}

/**
 * Spec 018 AC8: a schema error on the export body is answered with a fixed message — never the submitted values (the
 * package password).
 */
export function forensicErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): unknown {
  if ((error as { validation?: unknown }).validation !== undefined) return reply.status(400).send({ code: 'invalid', message: '导出参数无效（检查点区间、案件编号或口令格式）', traceId: request.id });
  throw error;
}
