// Spec 056 package D (migration 0060): artifacts. Every query runs under the tenant's RLS context; core decides who may
// create, read, submit, review and withdraw (the database adds the author ≠ reviewer backstop). Prototype: artifacts.content
// is plaintext L2 (synthetic data only; envelope encryption before going live). Lists never select the content.
import type { ArtifactFilter, ArtifactRecord, ArtifactScope, ArtifactStatus, ArtifactStore, ArtifactSummary } from '../../core/src/artifacts/index.ts';
import type { Database } from './pool.ts';

interface Row {
  id: string;
  tenant_id: string;
  space_id: string;
  author_id: string;
  author_login: string | null;
  author_name: string | null;
  title: string;
  scope: ArtifactScope;
  status: ArtifactStatus;
  content?: string;
  source_session_id: string;
  source_seq: string;
  model: string | null;
  reviewer_id: string | null;
  review_note: string | null;
  created_at: Date;
  updated_at: Date;
  submitted_at: Date | null;
  decided_at: Date | null;
}

const SUMMARY = `a.id, a.tenant_id, a.space_id, a.author_id, m.login as author_login, m.display_name as author_name, a.title, a.scope, a.status,
  a.source_session_id, a.source_seq, a.model, a.reviewer_id, a.review_note, a.created_at, a.updated_at, a.submitted_at, a.decided_at`;
const FROM = 'from artifacts a left join members m on m.tenant_id = a.tenant_id and m.id = a.author_id';

const toSummary = (r: Row): ArtifactSummary => ({
  id: r.id,
  tenantId: r.tenant_id,
  spaceId: r.space_id,
  authorId: r.author_id,
  ...(r.author_login === null ? {} : { authorLogin: r.author_login }),
  ...(r.author_name === null ? {} : { authorName: r.author_name }),
  title: r.title,
  scope: r.scope,
  status: r.status,
  sourceSessionId: r.source_session_id,
  sourceSeq: Number(r.source_seq),
  model: r.model,
  reviewerId: r.reviewer_id,
  reviewNote: r.review_note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  submittedAt: r.submitted_at,
  decidedAt: r.decided_at,
});

export class PgArtifactStore implements ArtifactStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async insert(tenantId: string, r: Pick<ArtifactRecord, 'spaceId' | 'authorId' | 'title' | 'scope' | 'status' | 'content' | 'sourceSessionId' | 'sourceSeq' | 'model'>): Promise<ArtifactRecord> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string }>('insert into artifacts (tenant_id, space_id, author_id, title, scope, status, content, source_session_id, source_seq, model) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id', [
        tenantId,
        r.spaceId,
        r.authorId,
        r.title,
        r.scope,
        r.status,
        r.content,
        r.sourceSessionId,
        r.sourceSeq,
        r.model,
      ]),
    );
    return (await this.get(tenantId, rows[0]!.id))!;
  }

  async get(tenantId: string, id: string): Promise<ArtifactRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${SUMMARY}, a.content ${FROM} where a.tenant_id = $1 and a.id = $2`, [tenantId, id]));
    const r = rows[0];
    return r === undefined ? undefined : { ...toSummary(r), content: r.content ?? '' };
  }

  async transition(tenantId: string, id: string, from: readonly ArtifactStatus[], to: ArtifactStatus, extra: { reviewerId?: string; reviewNote?: string | null; submitted?: boolean; decided?: boolean } = {}): Promise<ArtifactRecord | undefined> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update artifacts set status = $4, updated_at = now(),
            reviewer_id = case when $5::boolean then $6::uuid else reviewer_id end,
            review_note = case when $5::boolean then $7::text else review_note end,
            submitted_at = case when $8::boolean then now() else submitted_at end,
            decided_at = case when $9::boolean then now() else decided_at end
          where tenant_id = $1 and id = $2 and status = any($3::text[])`,
        [tenantId, id, [...from], to, extra.reviewerId !== undefined, extra.reviewerId ?? null, extra.reviewNote ?? null, extra.submitted === true, extra.decided === true],
      ),
    );
    return (rowCount ?? 0) === 0 ? undefined : this.get(tenantId, id);
  }

  async list(tenantId: string, f: ArtifactFilter): Promise<ArtifactSummary[]> {
    const anySpace = f.spaceIds === undefined || f.spaceIds === 'all';
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<Row>(
        `select ${SUMMARY} ${FROM}
          where a.tenant_id = $1
            and ($2::text[] is null or a.status = any($2::text[]))
            and ($3::uuid is null or a.author_id = $3)
            and ($4::text[] is null or a.scope = any($4::text[]))
            and ($5::boolean or a.space_id = any($6::uuid[]))
          order by a.updated_at desc limit $7`,
        [tenantId, f.status === undefined ? null : [...f.status], f.authorId ?? null, f.scopes === undefined ? null : [...f.scopes], anySpace, anySpace ? [] : [...(f.spaceIds as readonly string[])], f.limit],
      ),
    );
    return rows.map(toSummary);
  }
}
