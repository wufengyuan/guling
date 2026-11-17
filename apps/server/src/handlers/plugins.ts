// Spec 038: connector plugins (drafts, checks, submission, review, versions, retire / resume). DTOs follow
// internal.yaml (tag plugins); hashes are lowercase hex; bundles only to the author and reviewers (versions: not to
// auditors).
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PluginDraftRecord, PluginManifestTool, PluginVersionRecord, PluginView, ReviewView } from '@guling/core';
import { requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

const iso = (d: Date | null) => (d === null ? null : d.toISOString());

export const pluginDto = (v: PluginView) => ({
  id: v.id,
  spaceId: v.spaceId,
  name: v.name,
  title: v.title,
  description: v.description,
  status: v.status,
  suspendedReason: v.suspendedReason,
  currentVersion: v.currentVersion === null ? null : { id: v.currentVersion.id, version: v.currentVersion.version, approvedAt: v.currentVersion.approvedAt.toISOString() },
  serving: v.serving,
  mine: v.mine,
  ...(v.draftState !== undefined ? { draftState: v.draftState } : {}),
  createdAt: v.createdAt.toISOString(),
  updatedAt: v.updatedAt.toISOString(),
});

/** Manifest entries as the API shows them (bus name included; `_meta` dropped). */
const manifestDto = (pluginName: string | undefined, m: readonly PluginManifestTool[] | null) =>
  (m ?? []).map((t) => {
    const raw = t as PluginManifestTool & { busName?: string; kind?: string; level?: string };
    const meta = (t._meta?.guling ?? {}) as { kind?: string; level?: string };
    return {
      name: t.name,
      busName: raw.busName ?? (pluginName === undefined ? t.name : `${pluginName}_${t.name}`),
      title: t.title ?? t.name,
      description: t.description ?? '',
      kind: raw.kind ?? meta.kind ?? 'read',
      level: raw.level ?? meta.level ?? 'L0',
      inputSchema: t.inputSchema ?? { type: 'object' },
    };
  });

const checkDto = (d: PluginDraftRecord, pluginName?: string) => ({
  status: d.checkStatus,
  bundleHash: d.checkedBundleHash,
  current: d.checkedBundleHash !== null && d.checkedBundleHash === d.bundleHash,
  manifest: manifestDto(pluginName, d.checkManifest),
  manifestHash: d.checkManifestHash,
  problems: d.checkProblems,
  advisories: d.checkAdvisories.filter((a) => a.file !== undefined && a.line !== undefined),
  checkedAt: iso(d.checkedAt),
});

export const pluginDraftDto = (d: PluginDraftRecord, pluginName?: string) => ({
  id: d.id,
  pluginId: d.pluginId,
  state: d.state,
  bundle: d.bundle,
  bundleHash: d.bundleHash,
  files: d.bundle === null ? 0 : Object.keys(d.bundle.files).length,
  bytes: d.bundle === null ? 0 : Object.values(d.bundle.files).reduce((n, t) => n + Buffer.byteLength(t, 'utf8'), 0),
  check: checkDto(d, pluginName),
  syntheticOnly: d.syntheticOnly,
  reviewNote: d.reviewNote,
  submittedAt: iso(d.submittedAt),
  updatedAt: d.updatedAt.toISOString(),
});

const versionDto = (v: PluginVersionRecord, name: string, withBundle: boolean) => ({
  id: v.id,
  pluginId: v.pluginId,
  name,
  version: v.version,
  bundleHash: v.bundleHash,
  manifest: manifestDto(name, v.manifest),
  manifestHash: v.manifestHash,
  fallback: v.fallback,
  approvedAt: v.approvedAt.toISOString(),
  ...(withBundle ? { bundle: v.bundle } : {}),
});

const reviewDto = (r: ReviewView) => ({
  pluginId: r.pluginId,
  draftId: r.draftId,
  spaceId: r.spaceId,
  name: r.name,
  title: r.title,
  kind: r.kind,
  bundleHash: r.bundleHash,
  syntheticOnly: r.syntheticOnly,
  submittedAt: r.submittedAt.toISOString(),
  fallback: r.fallback,
  ...(r.bundle !== undefined ? { bundle: r.bundle } : {}),
  ...(r.draft !== undefined ? { check: checkDto(r.draft, r.name) } : {}),
  ...(r.current !== undefined ? { current: r.current } : {}),
});

type P = { spaceId: string; pluginId: string; versionId: string };
const p = (req: FastifyRequest) => requireCtx(req).principal;
const params = (req: FastifyRequest) => req.params as P;

export function pluginHandlers(deps: ServerDeps): Record<string, Handler> {
  const svc = deps.plugins;
  const nameOf = async (req: FastifyRequest) => (await svc.getPlugin(p(req), params(req).spaceId, params(req).pluginId)).name;
  return {
    listPlugins: async (req) => (await svc.listPlugins(p(req), params(req).spaceId)).map(pluginDto),
    async createPlugin(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { name: string; title: string; description?: string };
      return reply.status(201).send(pluginDto(await svc.createPlugin(p(req), params(req).spaceId, body)));
    },
    getPlugin: async (req) => pluginDto(await svc.getPlugin(p(req), params(req).spaceId, params(req).pluginId)),
    async deletePlugin(req: FastifyRequest, reply: FastifyReply) {
      await svc.deletePlugin(p(req), params(req).spaceId, params(req).pluginId);
      return reply.status(204).send();
    },
    retirePlugin: async (req) => pluginDto(await svc.retire(p(req), params(req).spaceId, params(req).pluginId)),
    resumePlugin: async (req) => pluginDto(await svc.resume(p(req), params(req).spaceId, params(req).pluginId)),
    listPluginVersions: async (req) => {
      const name = await nameOf(req);
      return (await svc.listVersions(p(req), params(req).spaceId, params(req).pluginId)).map((v) => versionDto(v, name, false));
    },
    getPluginVersion: async (req) => {
      const name = await nameOf(req);
      const r = await svc.getVersion(p(req), params(req).spaceId, params(req).pluginId, params(req).versionId);
      return versionDto(r.version, name, r.withBundle);
    },
    getPluginDraft: async (req) => pluginDraftDto(await svc.getDraft(p(req), params(req).spaceId, params(req).pluginId), await nameOf(req)),
    putPluginDraft: async (req) => pluginDraftDto(await svc.putDraft(p(req), params(req).spaceId, params(req).pluginId, (req.body as { bundle: unknown }).bundle), await nameOf(req)),
    checkPluginDraft: async (req) => pluginDraftDto(await svc.checkDraft(p(req), params(req).spaceId, params(req).pluginId), await nameOf(req)),
    submitPluginDraft: async (req) => pluginDraftDto(await svc.submit(p(req), params(req).spaceId, params(req).pluginId, req.body as { bundleHash: string; syntheticOnly: boolean }), await nameOf(req)),
    withdrawPluginDraft: async (req) => pluginDraftDto(await svc.withdraw(p(req), params(req).spaceId, params(req).pluginId), await nameOf(req)),
    listPluginReviews: async (req) => (await svc.listReviews(p(req), params(req).spaceId)).map(reviewDto),
    getPluginReview: async (req) => reviewDto(await svc.getReview(p(req), params(req).spaceId, params(req).pluginId)),
    approvePluginDraft: async (req) => {
      const v = await svc.approve(p(req), params(req).spaceId, params(req).pluginId, (req.body as { bundleHash: string }).bundleHash);
      const plugin = await deps.plugins.getPlugin(p(req), params(req).spaceId, params(req).pluginId).catch(() => undefined);
      return versionDto(v, plugin?.name ?? '', true);
    },
    async rejectPluginDraft(req: FastifyRequest, reply: FastifyReply) {
      await svc.reject(p(req), params(req).spaceId, params(req).pluginId, (req.body as { note: string }).note);
      return reply.status(204).send();
    },
  };
}
