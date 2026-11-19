// Spec 042: the workbench's market, plugin, skill and personal-instance calls (same-origin `/api/*` only). Types come
// from the generated OpenAPI contract.
import type { InternalComponents, InternalOperations } from '@guling/contracts';
import { ApiError, request } from './client.ts';

type S = InternalComponents['schemas'];
export type MyPlugins = S['MyPlugins'];
export type MyPlugin = MyPlugins['plugins'][number];
export type EntrySummary = S['MarketEntrySummary'];
export type EntryDetail = S['MarketEntryDetail'];
export type VersionPublic = S['MarketVersionPublic'];
export type InstallImpact = S['InstallImpact'];
export type Instance = S['Instance'];
export type InstallScope = 'member' | 'space' | 'tenant';
export type SkillList = InternalOperations['listSessionSkills']['responses']['200']['content']['application/json'];
export type SessionSkill = SkillList['skills'][number];
export type SkillContent = InternalOperations['getSessionSkillContent']['responses']['200']['content']['application/json'];
export type EntriesPage = { entries: EntrySummary[]; nextCursor: string | null };

const enc = encodeURIComponent;

/**
 * Spec 042 AC7 (security review M4): a preview is only a preview when the server says so (`dryRun === true`); anything
 * else is an error and the caller stops — a real write is never mistaken for a preview.
 */
async function preview(method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<InstallImpact> {
  const r = await request<{ impact?: InstallImpact; dryRun?: unknown }>(method, `${path}${path.includes('?') ? '&' : '?'}dryRun=true`, body);
  if (r?.dryRun !== true || r.impact === undefined) throw new ApiError(0, 'preview-invalid', '影响预览失败，请刷新后重试');
  return r.impact;
}

export const market = {
  myPlugins: (spaceId: string) => request<MyPlugins>('GET', `/api/me/plugins?spaceId=${enc(spaceId)}`),
  entries: (q: { spaceId: string; q?: string; source?: string; category?: string; sort?: string; cursor?: string }) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, v);
    return request<EntriesPage>('GET', `/api/market/entries?${p.toString()}`);
  },
  entry: (source: string, entryId: string) => request<EntryDetail>('GET', `/api/market/entries/${enc(source)}/${enc(entryId)}`),
  install: (body: { scope: InstallScope; spaceId?: string; source: string; entryId: string; versionId: string }) => request<{ installId: string; impact: InstallImpact }>('POST', '/api/market/installs', body),
  installPreview: (body: { scope: InstallScope; spaceId?: string; source: string; entryId: string; versionId: string }) => preview('POST', '/api/market/installs', body),
  update: (installId: string, versionId: string) => request<{ impact: InstallImpact }>('PATCH', `/api/market/installs/${enc(installId)}`, { versionId }),
  updatePreview: (installId: string, versionId: string) => preview('PATCH', `/api/market/installs/${enc(installId)}`, { versionId }),
  uninstall: (installId: string) => request<{ impact: InstallImpact }>('DELETE', `/api/market/installs/${enc(installId)}`),
  uninstallPreview: (installId: string) => preview('DELETE', `/api/market/installs/${enc(installId)}`),
  disable: (body: { scope: 'member' | 'space'; spaceId?: string; packageName: string; rowId?: string }) => request<{ id: string; impact: InstallImpact }>('POST', '/api/market/disables', body),
  disablePreview: (body: { scope: 'member' | 'space'; spaceId?: string; packageName: string; rowId?: string }) => preview('POST', '/api/market/disables', body),
  enable: (id: string) => request<void>('DELETE', `/api/market/disables/${enc(id)}`),
  enablePreview: (id: string) => preview('DELETE', `/api/market/disables/${enc(id)}`),
  skills: (sessionId: string) => request<SkillList>('GET', `/api/sessions/${enc(sessionId)}/skills`),
  skillContent: (sessionId: string, q: { source: string; name: string; plugin?: string }) =>
    request<SkillContent>('GET', `/api/sessions/${enc(sessionId)}/skill-content?source=${enc(q.source)}&name=${enc(q.name)}${q.plugin === undefined ? '' : `&plugin=${enc(q.plugin)}`}`),
  myInstances: () => request<Instance[]>('GET', '/api/me/instances'),
  restart: (instanceId: string) => request<void>('POST', `/api/me/instances/${enc(instanceId)}/restart`),
  resetWorkspace: (instanceId: string) => request<unknown>('POST', `/api/me/instances/${enc(instanceId)}/workspace/reset`, { confirm: true }),
  exportUrl: (instanceId: string) => `/api/me/instances/${enc(instanceId)}/workspace/export`,
};
