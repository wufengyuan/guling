// Spec 045: the console's calls over existing interfaces (internal.yaml markets and platform, data-gateway.yaml,
// authoring.yaml review trials) and the three read-only admin-console.yaml routes. Types come from the generated
// contracts; every path segment is encoded. The server decides every request — the console only reflects answers.
import type { AdminConsoleComponents, DataGatewayComponents, InternalComponents } from '@guling/contracts';
import { ApiError, request } from './client.ts';

type I = InternalComponents['schemas'];
type A = AdminConsoleComponents['schemas'];
type D = DataGatewayComponents['schemas'];
export type VersionMeta = I['MarketVersionMeta'];
export type VersionView = I['MarketVersionView'];
export type VersionContent = NonNullable<VersionView['content']>;
export type FileContent = I['MarketFileContent'];
export type PackageRequest = I['PackageRequest'];
export type PackageDecision = I['PackageDecision'];
export type PlatformEntryForTenant = I['PlatformEntryForTenant'];
export type Tenant = I['Tenant'];
export type TenantInstall = A['TenantInstall'];
export type SpaceDisable = A['SpaceDisable'];
export type DataPluginSpace = A['DataPluginSpace'];
export type SpaceDataPlugin = A['SpaceDataPlugin'];
export type AllowlistEntry = D['AllowlistEntry'];
export type DataRunner = D['DataRunner'];
export type DataTool = D['DataTool'];
export type ToolConfirmation = D['ToolConfirmationInput'];
export type PersonalSettings = I['PersonalSettings'];
export type RevocationRequest = { sha256: string; firstAt: string; lastAt: string; count: number; resolvedAt: string | null };
export type ReviewSource = 'tenant' | 'platform' | 'fallback';
export type InstallsPage = { installs: TenantInstall[]; disables: SpaceDisable[]; nextCursor: string | null };

const enc = encodeURIComponent;
const qs = (q: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, v);
  const s = p.toString();
  return s === '' ? '' : `?${s}`;
};
const versionBase = (source: ReviewSource) => (source === 'tenant' ? '/api/admin/market/versions' : source === 'platform' ? '/api/platform/market/versions' : '/api/platform/market/tenant-reviews');

/** The opaque fallback reviewer (the console never names a platform admin). */
export const PLATFORM_FALLBACK = 'platform-fallback';

export const consoleApi = {
  // ── market review (tenant, platform, fallback) ──
  versions: (source: 'tenant' | 'platform', state?: string) => request<VersionMeta[]>('GET', `${versionBase(source)}${qs({ state })}`),
  fallbackReviews: () => request<VersionMeta[]>('GET', '/api/platform/market/tenant-reviews'),
  version: (source: ReviewSource, versionId: string) => request<VersionView>('GET', `${versionBase(source)}/${enc(versionId)}`),
  file: (source: ReviewSource, versionId: string, q: { package: string; version: string; path: string }) =>
    request<FileContent>('GET', `${versionBase(source)}/${enc(versionId)}/file${qs(q)}`),
  decide: (source: ReviewSource, versionId: string, body: { decision: 'approve' | 'return'; archiveSha256: string; comment?: string }) =>
    request<void>('POST', `${versionBase(source)}/${enc(versionId)}/decision`, body),
  assignReviewer: (source: 'tenant' | 'platform', versionId: string, reviewerId: string) => request<void>('POST', `${versionBase(source)}/${enc(versionId)}/reviewer`, { reviewerId }),
  recheck: (source: 'tenant' | 'platform', versionId: string) => request<void>('POST', `${versionBase(source)}/${enc(versionId)}/recheck`),
  withdraw: (source: 'tenant' | 'platform', versionId: string, body: { reason: string; security: boolean }) => request<void>('POST', `${versionBase(source)}/${enc(versionId)}/withdraw`, body),
  promote: (versionId: string, body: { consent: true; attribution: 'neutral' | 'tenant' }) => request<{ platformVersionId: string }>('POST', `/api/admin/market/versions/${enc(versionId)}/promote`, body),
  createEntry: (body: { packageName: string; title: string; description: string; categories: string[]; labels: string[] }) => request<{ entryId: string }>('POST', '/api/admin/market/entries', body),
  reviewTrial: (spaceId: string, versionId: string, source?: 'platform') => request<unknown>('POST', '/api/authoring/review-trials', { spaceId, versionId, ...(source === undefined ? {} : { source }) }),
  // ── platform openings (tenant admin) ──
  platformEntries: () => request<{ openAll: string | null; entries: PlatformEntryForTenant[] }>('GET', '/api/admin/market/platform-entries'),
  openEntry: (entryId: string) => request<{ openingId: string; skipped: { entryId: string; conflicts: string[] }[] }>('POST', '/api/admin/market/platform-openings', { entryId }),
  openAll: () => request<{ openingId: string; skipped: { entryId: string; conflicts: string[] }[] }>('POST', '/api/admin/market/platform-openings', { all: true, confirm: true }),
  closeOpening: (openingId: string) => request<void>('DELETE', `/api/admin/market/platform-openings/${enc(openingId)}`),
  // ── platform admin ──
  tenants: () => request<Tenant[]>('GET', '/api/admin/tenants'),
  createTenant: (body: { code: string; name: string }) => request<Tenant>('POST', '/api/admin/tenants', body),
  packageRequests: () => request<PackageRequest[]>('GET', '/api/platform/market/package-requests'),
  packageDecisions: () => request<PackageDecision[]>('GET', '/api/platform/market/package-decisions'),
  createDecision: (body: Record<string, unknown>) => request<{ id: string; effective: boolean }>('POST', '/api/platform/market/package-decisions', body),
  confirmDecision: (id: string) => request<void>('POST', `/api/platform/market/package-decisions/${enc(id)}/confirm`),
  revokeDecision: (id: string) => request<void>('DELETE', `/api/platform/market/package-decisions/${enc(id)}`),
  revocationRequests: () => request<RevocationRequest[]>('GET', '/api/platform/market/revocation-requests'),
  resolveRevocation: (sha256: string, body: { action: 'revoke' | 'dismiss'; reason: string; versionId?: string }) => request<void>('POST', `/api/platform/market/revocation-requests/${enc(sha256)}/resolve`, body),
  allowlist: (tenantId: string) => request<AllowlistEntry[]>('GET', `/api/platform/data-allowlists${qs({ tenantId })}`),
  createAllowlist: (body: { tenantId: string; cidr: string; ports: number[]; hostSuffix?: string; note?: string }) => request<AllowlistEntry>('POST', '/api/platform/data-allowlists', body),
  deleteAllowlist: (entryId: string) => request<void>('DELETE', `/api/platform/data-allowlists/${enc(entryId)}`),
  runners: () => request<DataRunner[]>('GET', '/api/platform/data-runners'),
  // ── installs (admin-console.yaml) ──
  installs: (q: { list?: 'installs' | 'disables'; scope?: string; spaceId?: string; packageName?: string; cursor?: string }) => request<InstallsPage>('GET', `/api/admin/market/installs${qs(q)}`),
  // ── data plugins ──
  dataSpaces: (installId: string) => request<{ installId: string; spaces: DataPluginSpace[] }>('GET', `/api/admin/data-plugins/${enc(installId)}/spaces`),
  spaceDataPlugins: (spaceId: string) => request<SpaceDataPlugin[]>('GET', `/api/admin/spaces/${enc(spaceId)}/data-plugins`),
  putSpaceRoles: (spaceId: string, installId: string, body: { ceilingRoles?: string[] | null; roles?: string[] | null }) => request<unknown>('PUT', `/api/admin/spaces/${enc(spaceId)}/data-plugins/${enc(installId)}/roles`, body),
  confirmTool: (installId: string, server: string, tool: string, body: ToolConfirmation) => request<DataTool>('PUT', `/api/admin/data-plugins/${enc(installId)}/tools/${enc(server)}/${enc(tool)}`, body),
  putBindings: (installId: string, bindings: { server: string; source: string; dataSourceId: string; credentialRef: string; accountAck: boolean }[]) =>
    request<unknown>('PUT', `/api/admin/data-plugins/${enc(installId)}/bindings`, { bindings }),
  restartData: (installId: string) => request<void>('POST', `/api/admin/data-plugins/${enc(installId)}/restart`),
  registerSource: (body: { name: string; protocol: 'postgresql' | 'https' | 'tls'; hostname: string; port: number }) => request<unknown>('POST', '/api/admin/data-sources', body),
  refreshSource: (id: string) => request<unknown>('POST', `/api/admin/data-sources/${enc(id)}/refresh`),
  deleteSource: (id: string) => request<void>('DELETE', `/api/admin/data-sources/${enc(id)}`),
  // ── personal instances ──
  personalSettings: () => request<PersonalSettings>('GET', '/api/admin/tenant/personal-instances'),
  setPersonalSettings: (s: PersonalSettings) => request<PersonalSettings>('PUT', '/api/admin/tenant/personal-instances', s),
  resetWorkspace: (instanceId: string) => request<unknown>('POST', `/api/admin/instances/${enc(instanceId)}/workspace/reset`, { confirm: true }),
};

/** Uploads an archive to a tenant entry (`application/octet-stream`); the reviewer is a member id or `platform-fallback`. */
export async function uploadArchive(entryId: string, reviewerId: string, file: Blob, onProgress?: (fraction: number) => void): Promise<VersionMeta> {
  const res = await fetch(`/api/admin/market/entries/${enc(entryId)}/versions${qs({ reviewerId })}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json', 'content-type': 'application/octet-stream' },
    body: file,
  });
  onProgress?.(1);
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new ApiError(res.status, String(body.code ?? 'error'), String(body.message ?? `上传失败（${res.status}）`));
  return body as unknown as VersionMeta;
}
