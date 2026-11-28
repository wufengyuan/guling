// Spec 056 package C: memory items (docs/04-api/openapi/memory.yaml) and the existing 偏好与约定 texts (internal.yaml
// `/api/instructions/{scope}/{scopeId}`). The item types mirror the generated `memory.ts` contract (packages/contracts);
// they are written out here until the contracts index exports `MemoryComponents` (integration step of spec 056).
import { request } from './client.ts';

export type MemoryScope = 'tenant' | 'space' | 'member';
export interface MemoryItem {
  id: string;
  scope: MemoryScope;
  spaceId: string | null;
  status: 'candidate' | 'confirmed';
  source: 'manual' | 'suggested';
  content: string;
  proposedBy: string;
  proposedByName: string | null;
  confirmedBy: string | null;
  createdAt: string;
  confirmedAt: string | null;
  updatedAt: string;
  revision: number;
  mine: boolean;
  canConfirm: boolean;
  canEdit: boolean;
}
export interface MemorySummary {
  tenantCandidates?: number;
  spaceCandidates: { spaceId: string; count: number }[];
  members: { memberId: string; count: number }[];
}
export type InstructionScope = 'tenant' | 'space' | 'member';

const enc = encodeURIComponent;

export const memoryApi = {
  list: (scope: MemoryScope, spaceId?: string) => request<MemoryItem[]>('GET', `/api/memory?scope=${scope}${spaceId === undefined ? '' : `&spaceId=${enc(spaceId)}`}`),
  create: (scope: MemoryScope, content: string, spaceId?: string) => request<MemoryItem>('POST', '/api/memory', { scope, content, ...(spaceId === undefined ? {} : { spaceId }) }),
  update: (id: string, content: string, revision: number) => request<MemoryItem>('PATCH', `/api/memory/${enc(id)}`, { content, revision }),
  remove: (id: string) => request<void>('DELETE', `/api/memory/${enc(id)}`),
  confirm: (id: string, revision: number) => request<MemoryItem>('POST', `/api/memory/${enc(id)}/confirm`, { revision }),
  reject: (id: string) => request<void>('POST', `/api/memory/${enc(id)}/reject`),
  summary: () => request<MemorySummary>('GET', '/api/admin/memory/summary'),
  instructions: (scope: InstructionScope, scopeId: string) => request<{ content: string }>('GET', `/api/instructions/${scope}/${enc(scopeId)}`),
  putInstructions: (scope: InstructionScope, scopeId: string, content: string) => request<void>('PUT', `/api/instructions/${scope}/${enc(scopeId)}`, { content }),
};

export const memoryKey = (scope: MemoryScope, spaceId?: string) => ['memory', scope, spaceId ?? ''];
export const MEMORY_MAX_CHARS = 500;
