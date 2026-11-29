// Admin console endpoints (spec 007). The server is the only authority; the console only reflects its answers.
import { request, requestBinary, type Schemas } from './client.ts';

export type Member = Schemas['Member'];
export type Space = Schemas['Space'];
export type SpaceMemberInfo = Schemas['SpaceMemberInfo'];
export type SpaceConfig = Schemas['SpaceConfig'];
export type SpaceConfigVersion = Schemas['SpaceConfigVersion'];
export type ModelEntry = Schemas['ModelEntry'];
export type ModelInput = Schemas['ModelInput'];
export type ModelBackendInfo = Schemas['ModelBackendInfo'];
export type Instance = Schemas['Instance'];
export type AuditEntry = Schemas['AuditEntry'];
export type AuditVerification = Schemas['AuditVerification'];
export type KernelVersions = Schemas['KernelVersions'];
export type AuditArchive = Schemas['AuditArchive'];
export type CheckpointSummary = Schemas['CheckpointSummary'];
export type ForensicExportRequest = Schemas['ForensicExportRequest'];
export type TenantRetention = Schemas['TenantRetention'];
export type VerifyMode = Schemas['AuditVerifyRequest']['mode'];

export interface AuditQuery {
  type?: string;
  /** Spec 045: plugin / market / data-plugin / instance (server-side fixed table). */
  category?: string;
  actor?: string;
  sessionId?: string;
  from?: string;
  to?: string;
  before?: number;
  limit?: number;
}

const enc = encodeURIComponent;

const qs = (q: object) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s === '' ? '' : `?${s}`;
};

export const admin = {
  members: () => request<Member[]>('GET', '/api/admin/members'),
  // No password = sign-in through the organisation's IdP only (spec 016 AC10).
  createMember: (input: { login: string; displayName: string; password?: string; tenantRoles: string[] }) => request<Member>('POST', '/api/admin/members', input),
  setMemberStatus: (id: string, status: 'active' | 'disabled') => request<Member>('PUT', `/api/admin/members/${enc(id)}/status`, { status }),
  setMemberSso: (id: string, enabled: boolean) => request<Member>('PUT', `/api/admin/members/${enc(id)}/sso`, { enabled }),
  setMemberRoles: (id: string, tenantRoles: string[]) => request<Member>('PUT', `/api/admin/members/${enc(id)}/roles`, { tenantRoles }),
  spaces: () => request<Space[]>('GET', '/api/admin/spaces'),
  createSpace: (name: string) => request<Space>('POST', '/api/admin/spaces', { name }),
  setSpaceStatus: (id: string, status: 'active' | 'disabled') => request<Space>('PUT', `/api/admin/spaces/${enc(id)}/status`, { status }),
  spaceMembers: (id: string) => request<SpaceMemberInfo[]>('GET', `/api/admin/spaces/${enc(id)}/members`),
  putSpaceMember: (spaceId: string, memberId: string, roles: string[]) => request<unknown>('PUT', `/api/admin/spaces/${enc(spaceId)}/members/${enc(memberId)}`, { roles }),
  spaceConfig: (id: string) => request<SpaceConfigVersion>('GET', `/api/admin/spaces/${enc(id)}/config`),
  putSpaceConfig: (id: string, revision: number, config: SpaceConfig) => request<SpaceConfigVersion>('PUT', `/api/admin/spaces/${enc(id)}/config`, { revision, config }),
  /** `null`: follow the production version again. */
  setSpaceKernel: (id: string, kernelVersion: string | null) => request<Space>('PUT', `/api/admin/spaces/${enc(id)}/kernel`, { kernelVersion }),
  kernels: () => request<KernelVersions>('GET', '/api/admin/kernels'),
  models: () => request<ModelEntry[]>('GET', '/api/admin/models'),
  /** Spec 022 AC1: the deployment's backends (names and egress only). */
  modelBackends: () => request<ModelBackendInfo[]>('GET', '/api/admin/model-backends'),
  putModel: (name: string, input: ModelInput) => request<ModelEntry>('PUT', `/api/admin/models/${enc(name)}`, input),
  deleteModel: (name: string) => request<void>('DELETE', `/api/admin/models/${enc(name)}`),
  egress: () => request<{ allowed: boolean }>('GET', '/api/admin/tenant/egress'),
  setEgress: (allowed: boolean) => request<{ allowed: boolean }>('PUT', '/api/admin/tenant/egress', { allowed }),
  instances: () => request<{ instances: Instance[]; personalQuota: { running: number; tenantMax: number; memberMax: number; refused: Record<string, number> } }>('GET', '/api/admin/instances'),
  restartInstance: (id: string) => request<void>('POST', `/api/admin/instances/${enc(id)}/restart`),
  stopInstance: (id: string) => request<void>('POST', `/api/admin/instances/${enc(id)}/stop`),
  audit: (q: AuditQuery) => request<AuditEntry[]>('GET', `/api/admin/audit${qs(q)}`),
  verifyAudit: (mode: VerifyMode = 'incremental') => request<AuditVerification>('POST', '/api/admin/audit/verify', { mode }),
  // Spec 018 AC7 / AC8 / AC10.
  auditArchive: (before?: number, limit = 20) => request<AuditArchive>('GET', `/api/admin/audit/archive${qs({ before, limit })}`),
  // The package password travels only in this request body: never in a URL, a log or browser storage.
  exportForensicPackage: (input: ForensicExportRequest) => requestBinary('/api/admin/audit/forensic-packages', input),
  retention: () => request<TenantRetention>('GET', '/api/admin/tenant/retention'),
  setRetention: (sessionRetentionDays: number | null) => request<TenantRetention>('PUT', '/api/admin/tenant/retention', { sessionRetentionDays }),
};

/**
 * Menu visibility only — the server decides (spec 007 AC1). Spec 048: a platform role never implies a tenant role —
 * `tenantAdmin` and `auditor` read the tenant roles only; `auditReader` is `audit.read` (auditor or platform admin).
 */
export function consoleAccess(me: Schemas['Me']) {
  const ownedSpaces = me.spaces.filter((s) => s.roles.includes('space_owner'));
  const tenantAdmin = me.member.tenantRoles.includes('tenant_admin');
  const auditor = me.member.tenantRoles.includes('auditor');
  // Spec 045: the platform area only for platform admins.
  const platform = me.member.platformAdmin;
  // Spec 048 (D6): audit search is the one tenant interface the platform role is granted (own tenant only).
  const auditReader = auditor || platform;
  // Spec 018 AC8: only a tenant auditor who is neither a tenant admin nor a platform admin may export.
  const exporter = auditor && !tenantAdmin && !platform;
  // Spec 018 AC10: tenant admins set the retention; auditors read it.
  const retentionEditor = tenantAdmin;
  const retentionReader = auditor;
  return { tenantAdmin, platform, ownedSpaces, auditor, auditReader, exporter, retentionEditor, retentionReader, any: tenantAdmin || ownedSpaces.length > 0 || auditor || platform };
}

/**
 * Forensic package password (spec 018 AC8): 26 base32 characters from `crypto.getRandomValues`. 32 divides 256, so
 * `byte & 31` is unbiased. Generated per export, shown once, never stored or logged.
 */
export function forensicPassword(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let out = '';
  for (const b of crypto.getRandomValues(new Uint8Array(26))) out += alphabet[b & 31];
  return out;
}

/** Browser-generated initial password, shown once (spec 007 AC2). */
export function initialPassword(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  // Rejection sampling: 256 is not a multiple of the alphabet size, so plain modulo would be biased.
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) if (b < limit && out.length < 16) out += alphabet[b % alphabet.length];
  }
  return out;
}
