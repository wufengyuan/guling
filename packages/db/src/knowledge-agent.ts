// Spec 056 P1 (migration 0065): the data plane's read of the knowledge base for the built-in `kb_search`. guling_dataplane
// holds column grants only (never kb_versions.content); every query runs under the session tenant's RLS context and
// names the tenant and the space taken from the verified credential context. Only the current version of active
// documents, and only the levels the tool bus allowed.
import type { Database } from './pool.ts';

type Level = 'L0' | 'L1' | 'L2';
export interface PgKbAgentHit {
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

const LEVELS: readonly string[] = ['L0', 'L1', 'L2'];

export class PgKbAgentSearch {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async candidates(tenantId: string, spaceId: string, patterns: readonly string[], levels: readonly string[], limit: number): Promise<PgKbAgentHit[]> {
    const allowed = levels.filter((l) => LEVELS.includes(l));
    if (patterns.length === 0 || allowed.length === 0) return [];
    const { rows } = await this.db.withTenant(tenantId, async (tx) => {
      // Shared sessions have no per-session rate limit: one search may not hold a connection for long.
      await tx.query("select set_config('statement_timeout', '3000', true)");
      return tx.query<{ document_id: string; title: string; level: Level; version_id: string; version: number; seq: number; text: string; start_offset: number; end_offset: number; heading: string | null }>(
        `select d.id as document_id, d.title, d.level, v.id as version_id, v.version, c.seq, c.text, c.start_offset, c.end_offset, c.heading
           from kb_documents d
           join kb_versions v on v.tenant_id = d.tenant_id and v.document_id = d.id and v.version = d.current_version
           join kb_chunks c on c.tenant_id = v.tenant_id and c.version_id = v.id
          where d.tenant_id = $1 and d.space_id = $2 and d.status = 'active' and d.level = any ($5::text[]) and c.text ilike any ($3::text[])
          order by (select count(*) from unnest($3::text[]) as p (pattern) where c.text ilike p.pattern) desc, d.updated_at desc, c.seq
          limit $4`,
        [tenantId, spaceId, [...patterns], limit, allowed],
      );
    });
    return rows.map((r) => ({ documentId: r.document_id, title: r.title, level: r.level, versionId: r.version_id, version: r.version, seq: r.seq, text: r.text, start: r.start_offset, end: r.end_offset, heading: r.heading }));
  }
}
