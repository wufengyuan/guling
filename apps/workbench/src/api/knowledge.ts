// Spec 056 package B: 控制台 › 知识库 (docs/04-api/openapi/knowledge.yaml). The server decides who may manage which
// space; the console only shows what it is given. Types mirror the document's schemas (KnowledgeComponents once the
// contracts index exports them).
import { request } from './client.ts';

export type KbLevel = 'L0' | 'L1' | 'L2';
export type KbFormat = 'markdown' | 'text';
export interface KbDocument {
  id: string;
  spaceId: string;
  title: string;
  level: KbLevel;
  status: 'active' | 'retired';
  currentVersion: number;
  currentVersionId: string;
  bytes: number;
  chunkCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface KbVersion {
  id: string;
  documentId: string;
  version: number;
  format: KbFormat;
  bytes: number;
  chunkCount: number;
  createdBy: string;
  createdAt: string;
  current: boolean;
}
export interface KbDocumentDetail {
  document: KbDocument;
  versions: KbVersion[];
}
export interface KbChunk {
  seq: number;
  text: string;
  start: number;
  end: number;
  heading?: string;
}
export interface KbChunksView {
  document: Pick<KbDocument, 'id' | 'spaceId' | 'title' | 'level' | 'status'>;
  version: KbVersion;
  chunks: KbChunk[];
}
export interface KbSearchHit extends KbChunk {
  documentId: string;
  title: string;
  level: KbLevel;
  versionId: string;
  version: number;
  score: number;
}
export interface KbSearchResult {
  terms: string[];
  hits: KbSearchHit[];
}
export interface KbDocumentInput {
  title: string;
  level: KbLevel | 'L3';
  format?: KbFormat;
  content: string;
}

const enc = encodeURIComponent;

export const kbApi = {
  documents: (spaceId: string) => request<KbDocument[]>('GET', `/api/admin/spaces/${enc(spaceId)}/kb/documents`),
  create: (spaceId: string, input: KbDocumentInput) => request<KbDocumentDetail>('POST', `/api/admin/spaces/${enc(spaceId)}/kb/documents`, input),
  document: (documentId: string) => request<KbDocumentDetail>('GET', `/api/admin/kb/documents/${enc(documentId)}`),
  addVersion: (documentId: string, input: { content: string; format?: KbFormat }) => request<KbDocumentDetail>('POST', `/api/admin/kb/documents/${enc(documentId)}/versions`, input),
  retire: (documentId: string) => request<void>('DELETE', `/api/admin/kb/documents/${enc(documentId)}`),
  chunks: (versionId: string) => request<KbChunksView>('GET', `/api/admin/kb/versions/${enc(versionId)}/chunks`),
  search: (spaceId: string, query: string) => request<KbSearchResult>('POST', `/api/admin/spaces/${enc(spaceId)}/kb/search`, { query }),
};

export const LEVEL_TEXT: Record<KbLevel, string> = { L0: 'L0 公开', L1: 'L1 内部', L2: 'L2 敏感' };
export const LEVEL_COLOR: Record<KbLevel, string> = { L0: 'default', L1: 'blue', L2: 'orange' };

/** The format of an uploaded file by its name (`.md` / `.markdown` → Markdown; anything else is plain text). */
export const formatOfFile = (name: string): KbFormat => (/\.(md|markdown)$/i.test(name) ? 'markdown' : 'text');
/** Accepted upload size in UTF-8 bytes (the server checks again). */
export const KB_MAX_BYTES = 1_000_000;

export const formatBytes = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(2)} MB`);
