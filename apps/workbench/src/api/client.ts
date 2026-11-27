// Typed, same-origin fetch wrapper (spec 006). Types come from the generated OpenAPI contract.
import type { InternalComponents } from '@guling/contracts';

export type Schemas = InternalComponents['schemas'];
export type Me = Schemas['Me'];
export type Session = Schemas['Session'];
export type Approval = Schemas['Approval'];
export type ApprovalStatus = Schemas['ApprovalStatus'];
export type Purpose = Session['purpose'];
export type MySpace = Me['spaces'][number];
export type SpaceGrant = Schemas['SpaceGrant'];
export type SpaceGrantStatus = Schemas['SpaceGrantStatus'];
export type BreakGlass = Schemas['BreakGlass'];
export type BreakGlassReport = Schemas['BreakGlassReport'];
export type AuditEntry = Schemas['AuditEntry'];
export type PresetSummary = Schemas['PresetSummary'];
export type PresetContent = Schemas['PresetContent'];
export type PresetDraft = Schemas['PresetDraft'];
export type PresetCheckIssue = Schemas['PresetCheckIssue'];
export type PresetReview = Schemas['PresetReview'];
export type PresetRevision = Schemas['PresetRevision'];
export type Plugin = Schemas['Plugin'];
export type PluginDraft = Schemas['PluginDraft'];
export type PluginBundle = Schemas['PluginBundle'];
export type PluginVersion = Schemas['PluginVersion'];
export type PluginReview = Schemas['PluginReview'];
export type PluginCheck = Schemas['PluginCheck'];

/** Error as returned by the server: Chinese `message`, safe to show. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Safe-to-show details from the server (e.g. affected spaces). */
  readonly details: string[];
  constructor(status: number, code: string, message: string, details: string[] = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

let unauthenticatedHandler: () => void = () => undefined;
const unauthenticatedListeners = new Set<() => void>();
const onUnauthenticated = () => {
  for (const fn of unauthenticatedListeners) fn();
  unauthenticatedHandler();
};
/** Called on any 401 (AC1): the app returns to the login page. */
export function setUnauthenticatedHandler(fn: () => void): void {
  unauthenticatedHandler = fn;
}
/** Spec 023 AC10: extra listeners for any 401 (revealed values are cleared at once); returns the unsubscribe function. */
export function addUnauthenticatedListener(fn: () => void): () => void {
  unauthenticatedListeners.add(fn);
  return () => void unauthenticatedListeners.delete(fn);
}

export async function request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, options: { quiet401?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, 'network', '网络连接失败，请检查网络后重试');
  }
  if (res.status === 401 && !options.quiet401) onUnauthenticated();
  if (!res.ok) throw await errorOf(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function errorOf(res: Response): Promise<ApiError> {
  const err = (await res.json().catch(() => ({}))) as { code?: string; message?: string; details?: unknown };
  const details = Array.isArray(err.details) ? err.details.filter((d): d is string => typeof d === 'string') : [];
  return new ApiError(res.status, err.code ?? 'error', err.message ?? `请求失败（${res.status}）`, details);
}

/**
 * A binary download (e.g. a forensic package, a plugin package): POST with a JSON body, or GET without one; the file as a
 * Blob plus the response headers.
 */
export async function requestBinary(path: string, body?: unknown): Promise<{ blob: Blob; headers: Headers }> {
  let res: Response;
  try {
    res = await fetch(path, body === undefined
      ? { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/gzip, application/octet-stream, application/json' } }
      : { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/octet-stream, application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new ApiError(0, 'network', '网络连接失败，请检查网络后重试');
  }
  if (res.status === 401) onUnauthenticated();
  if (!res.ok) throw await errorOf(res);
  return { blob: await res.blob(), headers: res.headers };
}

const enc = encodeURIComponent;

export const api = {
  login: (tenantCode: string, login: string, password: string) => request<Me>('POST', '/api/auth/login', { tenantCode, login, password }, { quiet401: true }),
  logout: () => request<void>('POST', '/api/auth/logout'),
  me: (opts: { quiet401?: boolean } = {}) => request<Me>('GET', '/api/me', undefined, opts),
  setSpace: (spaceId: string) => request<void>('PUT', '/api/me/space', { spaceId }),
  sessions: () => request<Session[]>('GET', '/api/sessions'),
  session: (id: string) => request<Session>('GET', `/api/sessions/${id}`),
  /** Spec 036: a published preset by name (absent = default) or the caller's own draft (a trial session). */
  createSession: (spaceId: string, purpose: Purpose, preset: { preset?: string; presetDraftId?: string; pluginDraftIds?: string[] } = {}) => request<Session>('POST', '/api/sessions', { spaceId, purpose, ...preset }),
  // Spec 038: connector plugins.
  plugins: (spaceId: string) => request<Plugin[]>('GET', `/api/spaces/${enc(spaceId)}/plugins`),
  createPlugin: (spaceId: string, body: { name: string; title: string; description?: string }) => request<Plugin>('POST', `/api/spaces/${enc(spaceId)}/plugins`, body),
  deletePlugin: (spaceId: string, id: string) => request<void>('DELETE', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}`),
  retirePlugin: (spaceId: string, id: string) => request<Plugin>('POST', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/retire`),
  resumePlugin: (spaceId: string, id: string) => request<Plugin>('POST', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/resume`),
  pluginVersions: (spaceId: string, id: string) => request<PluginVersion[]>('GET', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/versions`),
  pluginDraft: (spaceId: string, id: string) => request<PluginDraft>('GET', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/draft`),
  putPluginDraft: (spaceId: string, id: string, bundle: PluginBundle) => request<PluginDraft>('PUT', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/draft`, { bundle }),
  checkPluginDraft: (spaceId: string, id: string) => request<PluginDraft>('POST', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/draft/check`),
  submitPluginDraft: (spaceId: string, id: string, bundleHash: string) => request<PluginDraft>('POST', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/draft/submit`, { bundleHash, syntheticOnly: true }),
  withdrawPluginDraft: (spaceId: string, id: string) => request<PluginDraft>('POST', `/api/spaces/${enc(spaceId)}/plugins/${enc(id)}/draft/withdraw`),
  pluginReviews: (spaceId: string) => request<PluginReview[]>('GET', `/api/spaces/${enc(spaceId)}/plugin-reviews`),
  pluginReview: (spaceId: string, id: string) => request<PluginReview>('GET', `/api/spaces/${enc(spaceId)}/plugin-reviews/${enc(id)}`),
  approvePlugin: (spaceId: string, id: string, bundleHash: string) => request<PluginVersion>('POST', `/api/spaces/${enc(spaceId)}/plugin-reviews/${enc(id)}/approve`, { bundleHash }),
  rejectPlugin: (spaceId: string, id: string, note: string) => request<void>('POST', `/api/spaces/${enc(spaceId)}/plugin-reviews/${enc(id)}/reject`, { note }),
  spacePresets: (spaceId: string) => request<PresetSummary[]>('GET', `/api/spaces/${enc(spaceId)}/presets`),
  presetDrafts: (spaceId?: string) => request<PresetDraft[]>('GET', `/api/me/preset-drafts${spaceId ? `?spaceId=${enc(spaceId)}` : ''}`),
  createPresetDraft: (body: { spaceId: string; name?: string; presetId?: string; content: PresetContent }) => request<PresetDraft>('POST', '/api/me/preset-drafts', body),
  replacePresetDraft: (id: string, content: PresetContent) => request<PresetDraft>('PUT', `/api/me/preset-drafts/${enc(id)}`, { content }),
  deletePresetDraft: (id: string) => request<void>('DELETE', `/api/me/preset-drafts/${enc(id)}`),
  checkPresetDraft: (id: string) => request<PresetCheckIssue[]>('POST', `/api/me/preset-drafts/${enc(id)}/check`),
  submitPresetDraft: (id: string, contentHash: string) => request<PresetDraft>('POST', `/api/me/preset-drafts/${enc(id)}/submit`, { contentHash }),
  withdrawPresetDraft: (id: string) => request<PresetDraft>('POST', `/api/me/preset-drafts/${enc(id)}/withdraw`),
  presetReviews: (spaceId: string) => request<PresetReview[]>('GET', `/api/spaces/${enc(spaceId)}/preset-reviews`),
  presetReview: (spaceId: string, draftId: string) => request<PresetReview>('GET', `/api/spaces/${enc(spaceId)}/preset-reviews/${enc(draftId)}`),
  approvePreset: (spaceId: string, draftId: string, contentHash: string) => request<PresetRevision>('POST', `/api/spaces/${enc(spaceId)}/preset-reviews/${enc(draftId)}/approve`, { contentHash }),
  rejectPreset: (spaceId: string, draftId: string, note: string) => request<void>('POST', `/api/spaces/${enc(spaceId)}/preset-reviews/${enc(draftId)}/reject`, { note }),
  presetRevisions: (spaceId: string, presetId: string) => request<PresetRevision[]>('GET', `/api/spaces/${enc(spaceId)}/presets/${enc(presetId)}/revisions`),
  retirePreset: (spaceId: string, presetId: string, reason: string, endSessions: boolean) => request<{ closed: number }>('POST', `/api/spaces/${enc(spaceId)}/presets/${enc(presetId)}/retire`, { reason, endSessions }),
  closeSession: (id: string) => request<void>('DELETE', `/api/sessions/${id}`),
  /** Spec 052: `images` (base64, no data URI prefix) only when there are any. */
  send: (id: string, text: string, images: readonly { mimeType: string; data: string }[] = []) => request<{ queued: number }>('POST', `/api/sessions/${id}/messages`, images.length === 0 ? { text } : { text, images }),
  /** Spec 052: the address of a sent image (same-origin, cookie-authenticated). */
  imageUrl: (sessionId: string, imageId: string) => `/api/sessions/${enc(sessionId)}/images/${enc(imageId)}`,
  cancel: (id: string) => request<void>('POST', `/api/sessions/${id}/cancel`),
  approvals: (status: ApprovalStatus = 'pending') => request<Approval[]>('GET', `/api/approvals?status=${status}`),
  /** Spec 023 AC11 (M5): `attestation` only with approving a write — the approver's statement, recorded in the audit. */
  decide: (id: string, action: 'answer' | 'reject' | 'approve' | 'allow-once', text?: string, attestation?: 'verified-in-source-system') =>
    request<Approval>('POST', `/api/approvals/${id}/decision`, action === 'answer' ? { action, text } : action === 'approve' && attestation !== undefined ? { action, attestation } : { action }),
  // Spec 017. Reasons and review notes are L3 free text: they travel only in request bodies, never in a URL or a log.
  grantableSpaces: () => request<{ id: string; name: string }[]>('GET', '/api/space-grants/spaces'),
  spaceGrants: (view: 'mine' | 'managed', status?: SpaceGrantStatus) => request<SpaceGrant[]>('GET', `/api/space-grants?view=${view}${status ? `&status=${status}` : ''}`),
  requestGrant: (spaceId: string, reason: string, durationMinutes: number) => request<SpaceGrant>('POST', '/api/space-grants', { spaceId, reason, durationMinutes }),
  decideGrant: (id: string, action: 'approve' | 'reject', roles?: string[]) =>
    request<SpaceGrant>('POST', `/api/space-grants/${enc(id)}/decision`, action === 'approve' ? { action, roles } : { action }),
  revokeGrant: (id: string) => request<void>('POST', `/api/space-grants/${enc(id)}/revoke`),
  startBreakGlass: (sessionId: string, reason: string, minutes: number) => request<BreakGlass>('POST', `/api/sessions/${enc(sessionId)}/break-glass`, { reason, minutes }),
  endBreakGlass: (sessionId: string) => request<void>('DELETE', `/api/sessions/${enc(sessionId)}/break-glass`),
  breakGlassList: (review: 'pending' | 'all', limit = 200) => request<BreakGlassReport[]>('GET', `/api/break-glass?review=${review}&limit=${limit}`),
  breakGlassAudit: (id: string) => request<AuditEntry[]>('GET', `/api/break-glass/${enc(id)}/audit`),
  reviewBreakGlass: (id: string, outcome: 'appropriate' | 'inappropriate', note?: string) =>
    request<BreakGlassReport>('POST', `/api/break-glass/${enc(id)}/review`, note ? { outcome, note } : { outcome }),
};
