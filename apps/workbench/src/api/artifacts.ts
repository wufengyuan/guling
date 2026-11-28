// Spec 056 package D: the artifact center (docs/04-api/openapi/artifacts.yaml). "沉淀为产物" sends the session, the turn,
// a title and the scope only — the server takes the content from the session's events. Types come from the generated
// contract; imported by path until the contracts index exports them (integration step of spec 056).
import type { components } from '../../../../packages/contracts/src/generated/artifacts.ts';
import { request } from './client.ts';

type S = components['schemas'];
export type Artifact = S['Artifact'];
export type ArtifactScope = S['Scope'];
export type ArtifactStatus = S['Status'];

const enc = encodeURIComponent;

export const artifactsApi = {
  list: (view: 'mine' | 'published') => request<{ artifacts: Artifact[] }>('GET', `/api/artifacts?view=${view}`).then((r) => r.artifacts),
  create: (body: { sessionId: string; seq: number; title: string; scope: ArtifactScope }) => request<Artifact>('POST', '/api/artifacts', body),
  get: (id: string) => request<Artifact>('GET', `/api/artifacts/${enc(id)}`),
  submit: (id: string) => request<Artifact>('POST', `/api/artifacts/${enc(id)}/submit`),
  approve: (id: string) => request<Artifact>('POST', `/api/artifacts/${enc(id)}/approve`),
  reject: (id: string, note?: string) => request<Artifact>('POST', `/api/artifacts/${enc(id)}/reject`, note === undefined || note.trim() === '' ? {} : { note }),
  withdraw: (id: string) => request<Artifact>('POST', `/api/artifacts/${enc(id)}/withdraw`),
  review: (filter: { status?: ArtifactStatus; spaceId?: string } = {}) => {
    const q = new URLSearchParams(Object.entries(filter).filter((e): e is [string, string] => e[1] !== undefined)).toString();
    return request<{ artifacts: Artifact[] }>('GET', `/api/admin/artifacts${q === '' ? '' : `?${q}`}`).then((r) => r.artifacts);
  },
};

export const SCOPE_TEXT: Record<ArtifactScope, string> = { private: '本人', space: '空间', tenant: '租户' };
export const STATUS_TEXT: Record<ArtifactStatus, string> = { draft: '草稿', pending: '待审核', published: '已发布', rejected: '已退回', withdrawn: '已撤回' };
