// Spec 056 package B: an in-memory KnowledgeStore for unit tests (core and server). Synthetic data only.
import type { KbChunk, KbDocumentRecord, KbHitRecord, KbVersionRecord, KnowledgeStore } from '../src/knowledge/index.ts';

const strip = ({ content: _c, chunks: _k, ...v }: KbVersionRecord & { content: string; chunks: KbChunk[] }): KbVersionRecord => v;

export function memKnowledgeStore(spaceIds: readonly string[]) {
  const docs = new Map<string, Omit<KbDocumentRecord, 'currentVersionId' | 'bytes' | 'chunkCount'>>();
  const versions = new Map<string, KbVersionRecord & { content: string; chunks: KbChunk[] }>();
  const spaces = new Set(spaceIds);
  const full = (id: string): KbDocumentRecord | undefined => {
    const d = docs.get(id);
    if (d === undefined) return undefined;
    const v = [...versions.values()].find((x) => x.documentId === id && x.version === d.currentVersion)!;
    return { ...d, currentVersionId: v.id, bytes: v.bytes, chunkCount: v.chunkCount };
  };
  const store: KnowledgeStore = {
    spaceExists: async (_t, s) => spaces.has(s),
    listDocuments: async (_t, s) => [...docs.values()].filter((d) => d.spaceId === s).map((d) => full(d.id)!),
    document: async (_t, id) => full(id),
    lockDocument: async (_t, id) => full(id),
    versions: async (_t, id) => [...versions.values()].filter((v) => v.documentId === id).map(strip),
    version: async (_t, id) => {
      const v = versions.get(id);
      return v && strip(v);
    },
    insertDocument: async (_t, d) => void docs.set(d.id, { id: d.id, spaceId: d.spaceId, title: d.title, level: d.level, status: 'active', currentVersion: 1, createdBy: d.createdBy, createdAt: new Date(0), updatedAt: new Date(0) }),
    insertVersion: async (_t, v) => void versions.set(v.id, { id: v.id, documentId: v.documentId, version: v.version, format: v.format, bytes: v.bytes, chunkCount: v.chunks.length, contentSha256: v.contentSha256, createdBy: v.createdBy, createdAt: new Date(0), content: v.content, chunks: [...v.chunks] }),
    setCurrentVersion: async (_t, id, version) => void (docs.get(id)!.currentVersion = version),
    retire: async (_t, id) => void (docs.get(id)!.status = 'retired'),
    chunks: async (_t, id) => versions.get(id)?.chunks ?? [],
    searchCandidates: async (_t, s, patterns) => {
      const res = patterns.map((p) => new RegExp(p.slice(1, -1).replace(/\\(.)/g, '$1').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      const out: KbHitRecord[] = [];
      for (const d of docs.values()) {
        if (d.spaceId !== s || d.status !== 'active') continue;
        const v = [...versions.values()].find((x) => x.documentId === d.id && x.version === d.currentVersion)!;
        for (const c of v.chunks) if (res.some((r) => r.test(c.text))) out.push({ documentId: d.id, title: d.title, level: d.level, versionId: v.id, version: v.version, seq: c.seq, text: c.text, start: c.start, end: c.end, heading: c.heading ?? null });
      }
      return out;
    },
  };
  return { store, docs, versions };
}

