// Admin console endpoints (spec 007). The server is the only authority; the console only reflects its answers.
import { request, type Schemas } from './client.ts';

export type Member = Schemas['Member'];
export type Space = Schemas['Space'];
export type SpaceMemberInfo = Schemas['SpaceMemberInfo'];
export type SpaceConfig = Schemas['SpaceConfig'];
export type SpaceConfigVersion = Schemas['SpaceConfigVersion'];
export type ModelEntry = Schemas['ModelEntry'];
export type ModelInput = Schemas['ModelInput'];
export type Instance = Schemas['Instance'];
export type AuditEntry = Schemas['AuditEntry'];
export type AuditVerification = Schemas['AuditVerification'];
export type KernelVersions = Schemas['KernelVersions'];

export interface AuditQuery {
  type?: string;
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
  setSpaceKernel: (id: string, kernelVersion: string) => request<Space>('PUT', `/api/admin/spaces/${enc(id)}/kernel`, { kernelVersion }),
  kernels: () => request<KernelVersions>('GET', '/api/admin/kernels'),
  models: () => request<ModelEntry[]>('GET', '/api/admin/models'),
  putModel: (name: string, input: ModelInput) => request<ModelEntry>('PUT', `/api/admin/models/${enc(name)}`, input),
  deleteModel: (name: string) => request<void>('DELETE', `/api/admin/models/${enc(name)}`),
  egress: () => request<{ allowed: boolean }>('GET', '/api/admin/tenant/egress'),
  setEgress: (allowed: boolean) => request<{ allowed: boolean }>('PUT', '/api/admin/tenant/egress', { allowed }),
  instances: () => request<Instance[]>('GET', '/api/admin/instances'),
  restartInstance: (id: string) => request<void>('POST', `/api/admin/instances/${enc(id)}/restart`),
  audit: (q: AuditQuery) => request<AuditEntry[]>('GET', `/api/admin/audit${qs(q)}`),
  verifyAudit: () => request<AuditVerification>('POST', '/api/admin/audit/verify'),
};

/** Menu visibility only — the server decides (spec 007 AC1). */
export function consoleAccess(me: Schemas['Me']) {
  const isAdmin = me.member.platformAdmin || me.member.tenantRoles.includes('tenant_admin');
  const ownedSpaces = me.spaces.filter((s) => s.roles.includes('space_owner'));
  const auditor = me.member.platformAdmin || me.member.tenantRoles.includes('auditor');
  return { admin: isAdmin, ownedSpaces, auditor, any: isAdmin || ownedSpaces.length > 0 || auditor };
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
