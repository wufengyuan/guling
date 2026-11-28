// Spec 056 package B (migration 0057): the knowledge base — documents, versions and paragraph chunks of a space. Every
// query runs under the tenant's RLS context and names the tenant; core's `KnowledgeService` decides who may call what.
// The record types mirror core's `knowledge` port structurally (core's KnowledgeStore is satisfied by this class).
import type { Database } from './pool.ts';

type Level = 'L0' | 'L1' | 'L2';
type Format = 'markdown' | 'text';
interface Chunk {
  seq: number;
  text: string;
  start: number;
  end: number;
  heading?: string;
}
export interface PgKbDocument {
  id: string;
  spaceId: string;
  title: string;
  level: Level;
  status: 'active' | 'retired';
  currentVersion: number;
  currentVersionId: string;
  bytes: number;
  chunkCount: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface PgKbVersion {
  id: string;
  documentId: string;
  version: number;
  format: Format;
  bytes: number;
  chunkCount: number;
  contentSha256: string;
  createdBy: string;
  createdAt: Date;
}
export interface PgKbHit {
  documentId: string;
  title: string;
  level: Level;
  versionId: string;
  version: number;
  seq: number;
  text: string;
  start: number;
  end: number;
  heading: string | null;
}

/** Documents listed per space (newest first); the console shows them all. */
export const KB_LIST_LIMIT = 500;

type DocRow = { id: string; space_id: string; title: string; level: Level; status: 'active' | 'retired'; current_version: number; created_by: string; created_at: Date; updated_at: Date; version_id: string; bytes: number; chunk_count: number };
const DOC_SELECT = `select d.id, d.space_id, d.title, d.level, d.status, d.current_version, d.created_by, d.created_at, d.updated_at, v.id as version_id, v.bytes, v.chunk_count
  from kb_documents d join kb_versions v on v.tenant_id = d.tenant_id and v.document_id = d.id and v.version = d.current_version`;
const toDoc = (r: DocRow): PgKbDocument => ({
  id: r.id, spaceId: r.space_id, title: r.title, level: r.level, status: r.status, currentVersion: r.current_version, currentVersionId: r.version_id,
  bytes: r.bytes, chunkCount: r.chunk_count, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});
type VersionRow = { id: string; document_id: string; version: number; format: Format; bytes: number; chunk_count: number; content_sha256: string; created_by: string; created_at: Date };
const VERSION_COLS = 'id, document_id, version, format, bytes, chunk_count, content_sha256, created_by, created_at';
const toVersion = (r: VersionRow): PgKbVersion => ({ id: r.id, documentId: r.document_id, version: r.version, format: r.format, bytes: r.bytes, chunkCount: r.chunk_count, contentSha256: r.content_sha256, createdBy: r.created_by, createdAt: r.created_at });

export class PgKnowledgeStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async spaceExists(tenantId: string, spaceId: string): Promise<boolean> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query('select 1 from spaces where tenant_id = $1 and id = $2', [tenantId, spaceId]));
    return rows.length > 0;
  }
  async listDocuments(tenantId: string, spaceId: string): Promise<PgKbDocument[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<DocRow>(`${DOC_SELECT} where d.tenant_id = $1 and d.space_id = $2 order by d.status, d.updated_at desc, d.id limit ${KB_LIST_LIMIT}`, [tenantId, spaceId]));
    return rows.map(toDoc);
  }
  async document(tenantId: string, documentId: string): Promise<PgKbDocument | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<DocRow>(`${DOC_SELECT} where d.tenant_id = $1 and d.id = $2`, [tenantId, documentId]));
    return rows[0] && toDoc(rows[0]);
  }
  async lockDocument(tenantId: string, documentId: string): Promise<PgKbDocument | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<DocRow>(`${DOC_SELECT} where d.tenant_id = $1 and d.id = $2 for update of d`, [tenantId, documentId]));
    return rows[0] && toDoc(rows[0]);
  }
  async versions(tenantId: string, documentId: string): Promise<PgKbVersion[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<VersionRow>(`select ${VERSION_COLS} from kb_versions where tenant_id = $1 and document_id = $2 order by version desc`, [tenantId, documentId]));
    return rows.map(toVersion);
  }
  async version(tenantId: string, versionId: string): Promise<PgKbVersion | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<VersionRow>(`select ${VERSION_COLS} from kb_versions where tenant_id = $1 and id = $2`, [tenantId, versionId]));
    return rows[0] && toVersion(rows[0]);
  }
  async insertDocument(tenantId: string, d: { id: string; spaceId: string; title: string; level: Level; createdBy: string }): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('insert into kb_documents (tenant_id, id, space_id, title, level, created_by) values ($1, $2, $3, $4, $5, $6)', [tenantId, d.id, d.spaceId, d.title, d.level, d.createdBy]));
  }
  /** One version row and all its chunks in one transaction (one statement for the chunks). */
  async insertVersion(tenantId: string, v: { id: string; documentId: string; version: number; format: Format; content: string; contentSha256: string; bytes: number; createdBy: string; chunks: readonly Chunk[] }): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      await tx.query(
        'insert into kb_versions (tenant_id, id, document_id, version, format, content, content_sha256, bytes, chunk_count, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [tenantId, v.id, v.documentId, v.version, v.format, v.content, v.contentSha256, v.bytes, v.chunks.length, v.createdBy],
      );
      await tx.query(
        `insert into kb_chunks (tenant_id, version_id, seq, text, start_offset, end_offset, heading)
         select $1, $2, c.seq, c.text, c.start_offset, c.end_offset, c.heading
           from unnest($3::integer[], $4::text[], $5::integer[], $6::integer[], $7::text[]) as c (seq, text, start_offset, end_offset, heading)`,
        [tenantId, v.id, v.chunks.map((c) => c.seq), v.chunks.map((c) => c.text), v.chunks.map((c) => c.start), v.chunks.map((c) => c.end), v.chunks.map((c) => c.heading ?? null)],
      );
    });
  }
  async setCurrentVersion(tenantId: string, documentId: string, version: number): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update kb_documents set current_version = $3, updated_at = now() where tenant_id = $1 and id = $2', [tenantId, documentId, version]));
  }
  async retire(tenantId: string, documentId: string, by: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(`update kb_documents set status = 'retired', retired_at = now(), retired_by = $3, updated_at = now() where tenant_id = $1 and id = $2 and status = 'active'`, [tenantId, documentId, by]),
    );
  }
  async chunks(tenantId: string, versionId: string): Promise<Chunk[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ seq: number; text: string; start_offset: number; end_offset: number; heading: string | null }>('select seq, text, start_offset, end_offset, heading from kb_chunks where tenant_id = $1 and version_id = $2 order by seq', [tenantId, versionId]),
    );
    return rows.map((r) => ({ seq: r.seq, text: r.text, start: r.start_offset, end: r.end_offset, ...(r.heading === null ? {} : { heading: r.heading }) }));
  }
  /**
   * Chunks of the current version of the space's active documents matching any pattern, ordered by how many patterns
   * they match (core rescores and keeps the top hits). Patterns are `ILIKE` patterns built by core (`likePattern`).
   */
  async searchCandidates(tenantId: string, spaceId: string, patterns: readonly string[], limit: number): Promise<PgKbHit[]> {
    if (patterns.length === 0) return [];
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ document_id: string; title: string; level: Level; version_id: string; version: number; seq: number; text: string; start_offset: number; end_offset: number; heading: string | null }>(
        `select d.id as document_id, d.title, d.level, v.id as version_id, v.version, c.seq, c.text, c.start_offset, c.end_offset, c.heading
           from kb_documents d
           join kb_versions v on v.tenant_id = d.tenant_id and v.document_id = d.id and v.version = d.current_version
           join kb_chunks c on c.tenant_id = v.tenant_id and c.version_id = v.id
          where d.tenant_id = $1 and d.space_id = $2 and d.status = 'active' and c.text ilike any ($3::text[])
          order by (select count(*) from unnest($3::text[]) as p (pattern) where c.text ilike p.pattern) desc, d.updated_at desc, c.seq
          limit $4`,
        [tenantId, spaceId, [...patterns], limit],
      ),
    );
    return rows.map((r) => ({ documentId: r.document_id, title: r.title, level: r.level, versionId: r.version_id, version: r.version, seq: r.seq, text: r.text, start: r.start_offset, end: r.end_offset, heading: r.heading }));
  }
}
