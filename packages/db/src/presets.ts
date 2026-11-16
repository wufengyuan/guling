// PostgreSQL preset store (spec 036). RLS applies to every call; author reads filter by author_id in SQL (never
// fetch-then-compare). Calls inside a tenant transaction join it (ADR-0016).
import type { NewRevision, PresetContent, PresetDraftRecord, PresetDraftStatus, PresetRecord, PresetRevisionRecord, PresetStore } from '@guling/core';
import type { Database } from './pool.ts';

interface DraftRow {
  id: string;
  tenant_id: string;
  space_id: string;
  author_id: string;
  preset_id: string | null;
  name: string | null;
  title: string;
  description: string;
  instructions: string;
  tools: string[];
  routes: PresetContent['routes'];
  content_hash: Buffer;
  status: PresetDraftStatus;
  submitted_hash: Buffer | null;
  review_note: string | null;
  created_at: Date;
  updated_at: Date;
  submitted_at: Date | null;
}
const DRAFT_COLS = 'id, tenant_id, space_id, author_id, preset_id, name, title, description, instructions, tools, routes, content_hash, status, submitted_hash, review_note, created_at, updated_at, submitted_at';
const contentOf = (r: { title: string; description: string; instructions: string; tools: string[]; routes: PresetContent['routes'] }): PresetContent => ({ title: r.title, description: r.description, instructions: r.instructions, tools: r.tools, routes: r.routes });
const toDraft = (r: DraftRow): PresetDraftRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  spaceId: r.space_id,
  authorId: r.author_id,
  presetId: r.preset_id,
  name: r.name,
  content: contentOf(r),
  contentHash: r.content_hash.toString('hex'),
  status: r.status,
  submittedHash: r.submitted_hash?.toString('hex') ?? null,
  reviewNote: r.review_note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  submittedAt: r.submitted_at,
});

interface PresetRow {
  id: string;
  tenant_id: string;
  space_id: string;
  name: string;
  status: 'active' | 'retired';
  current_revision_id: string;
  end_sessions_requested: boolean;
}
const toPreset = (r: PresetRow): PresetRecord => ({ id: r.id, tenantId: r.tenant_id, spaceId: r.space_id, name: r.name, status: r.status, currentRevisionId: r.current_revision_id, endSessionsRequested: r.end_sessions_requested });
const PRESET_COLS = 'id, tenant_id, space_id, name, status, current_revision_id, end_sessions_requested';

interface RevisionRow {
  id: string;
  tenant_id: string;
  space_id: string;
  preset_id: string;
  name: string;
  revision: number;
  status: 'active' | 'retired';
  title: string;
  description: string;
  instructions: string;
  tools: string[];
  routes: PresetContent['routes'];
  content_hash: Buffer;
  approval_fallback: boolean;
  published_at: Date;
}
const REVISION_SELECT = `select r.id, r.tenant_id, r.space_id, r.preset_id, p.name, r.revision, p.status, r.title, r.description, r.instructions, r.tools, r.routes,
  r.content_hash, r.approval_fallback, r.published_at from preset_revisions r join presets p on p.tenant_id = r.tenant_id and p.id = r.preset_id`;
const toRevision = (r: RevisionRow): PresetRevisionRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  spaceId: r.space_id,
  presetId: r.preset_id,
  name: r.name,
  revision: r.revision,
  status: r.status,
  content: contentOf(r),
  contentHash: r.content_hash.toString('hex'),
  approvalFallback: r.approval_fallback,
  publishedAt: r.published_at,
});

const LIVE = "('starting', 'active', 'interrupted')";
const hex = (h: string) => Buffer.from(h, 'hex');

export class PgPresetStore implements PresetStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  private async drafts(tenantId: string, sql: string, values: unknown[]): Promise<PresetDraftRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<DraftRow>(sql, values));
    return rows.map(toDraft);
  }

  async listDrafts(tenantId: string, authorId: string, spaceId?: string): Promise<PresetDraftRecord[]> {
    return this.drafts(tenantId, `select ${DRAFT_COLS} from preset_drafts where author_id = $1 and ($2::uuid is null or space_id = $2) order by updated_at desc limit 100`, [authorId, spaceId ?? null]);
  }
  async getDraft(tenantId: string, authorId: string, draftId: string): Promise<PresetDraftRecord | undefined> {
    return (await this.drafts(tenantId, `select ${DRAFT_COLS} from preset_drafts where id = $1 and author_id = $2`, [draftId, authorId]))[0];
  }
  async lockOwnDraft(tenantId: string, authorId: string, draftId: string): Promise<PresetDraftRecord | undefined> {
    return (await this.drafts(tenantId, `select ${DRAFT_COLS} from preset_drafts where id = $1 and author_id = $2 for update`, [draftId, authorId]))[0];
  }
  async lockSubmitted(tenantId: string, spaceId: string, draftId: string, notAuthor: string): Promise<PresetDraftRecord | undefined> {
    // The row is locked whatever its status (the caller re-checks it), but only someone else's draft in this space.
    return (await this.drafts(tenantId, `select ${DRAFT_COLS} from preset_drafts where id = $1 and space_id = $2 and author_id <> $3 and status <> 'editing' for update`, [draftId, spaceId, notAuthor]))[0];
  }
  async countOpenDrafts(tenantId: string, authorId: string, spaceId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number }>("select count(*)::int as n from preset_drafts where author_id = $1 and space_id = $2 and status <> 'published'", [authorId, spaceId]));
    return rows[0]!.n;
  }
  async insertDraft(d: { id: string; tenantId: string; spaceId: string; authorId: string; presetId: string | null; name: string | null; content: PresetContent; contentHash: string }): Promise<PresetDraftRecord> {
    const rows = await this.drafts(
      d.tenantId,
      `insert into preset_drafts (id, tenant_id, space_id, author_id, preset_id, name, title, description, instructions, tools, routes, content_hash)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning ${DRAFT_COLS}`,
      [d.id, d.tenantId, d.spaceId, d.authorId, d.presetId, d.name, d.content.title, d.content.description, d.content.instructions, d.content.tools, JSON.stringify(d.content.routes), hex(d.contentHash)],
    );
    return rows[0]!;
  }
  async updateDraftContent(tenantId: string, authorId: string, draftId: string, c: PresetContent, contentHash: string): Promise<PresetDraftRecord | undefined> {
    const rows = await this.drafts(
      tenantId,
      `update preset_drafts set title = $3, description = $4, instructions = $5, tools = $6, routes = $7, content_hash = $8, updated_at = now()
        where id = $1 and author_id = $2 and status = 'editing' returning ${DRAFT_COLS}`,
      [draftId, authorId, c.title, c.description, c.instructions, c.tools, JSON.stringify(c.routes), hex(contentHash)],
    );
    return rows[0];
  }
  async setDraftState(tenantId: string, draftId: string, s: { status: PresetDraftStatus; submittedHash: string | null; reviewNote?: string | null; reviewedBy?: string | null; publishedRevisionId?: string | null; submitted?: boolean }): Promise<PresetDraftRecord> {
    const rows = await this.drafts(
      tenantId,
      `update preset_drafts set status = $2, submitted_hash = $3,
              review_note = case when $4 then $5 else review_note end,
              reviewed_by = case when $6 then $7::uuid else reviewed_by end,
              published_revision_id = case when $8 then $9::uuid else published_revision_id end,
              submitted_at = case when $10 then now() else submitted_at end,
              updated_at = now()
        where id = $1 returning ${DRAFT_COLS}`,
      [draftId, s.status, s.submittedHash === null ? null : hex(s.submittedHash), s.reviewNote !== undefined, s.reviewNote ?? null, s.reviewedBy !== undefined, s.reviewedBy ?? null, s.publishedRevisionId !== undefined, s.publishedRevisionId ?? null, s.submitted === true],
    );
    return rows[0]!;
  }
  async deleteDraft(tenantId: string, authorId: string, draftId: string): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) => tx.query("delete from preset_drafts where id = $1 and author_id = $2 and status <> 'published'", [draftId, authorId]));
    return (rowCount ?? 0) > 0;
  }
  async submissionsSince(tenantId: string, authorId: string, since: Date): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number }>("select count(*)::int as n from audit_events where type = 'preset.submitted' and actor = $1 and created_at > $2", [authorId, since]));
    return rows[0]!.n;
  }
  async listSubmitted(tenantId: string, spaceId: string, notAuthor: string): Promise<PresetDraftRecord[]> {
    return this.drafts(tenantId, `select ${DRAFT_COLS} from preset_drafts where space_id = $1 and status = 'submitted' and author_id <> $2 order by submitted_at limit 200`, [spaceId, notAuthor]);
  }
  async getSubmitted(tenantId: string, spaceId: string, draftId: string, notAuthor: string): Promise<PresetDraftRecord | undefined> {
    return (await this.drafts(tenantId, `select ${DRAFT_COLS} from preset_drafts where id = $1 and space_id = $2 and status = 'submitted' and author_id <> $3`, [draftId, spaceId, notAuthor]))[0];
  }
  async activeOwners(tenantId: string, spaceId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ member_id: string }>(
        "select sm.member_id from space_members sm join members m on m.tenant_id = sm.tenant_id and m.id = sm.member_id where sm.space_id = $1 and 'space_owner' = any(sm.roles) and m.status = 'active'",
        [spaceId],
      ),
    );
    return rows.map((r) => r.member_id);
  }

  private async presets(tenantId: string, sql: string, values: unknown[]): Promise<PresetRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<PresetRow>(sql, values));
    return rows[0] && toPreset(rows[0]);
  }
  getPreset(tenantId: string, spaceId: string, presetId: string): Promise<PresetRecord | undefined> {
    return this.presets(tenantId, `select ${PRESET_COLS} from presets where id = $1 and space_id = $2`, [presetId, spaceId]);
  }
  lockPreset(tenantId: string, spaceId: string, presetId: string): Promise<PresetRecord | undefined> {
    return this.presets(tenantId, `select ${PRESET_COLS} from presets where id = $1 and space_id = $2 for update`, [presetId, spaceId]);
  }
  lockPresetByName(tenantId: string, spaceId: string, name: string): Promise<PresetRecord | undefined> {
    return this.presets(tenantId, `select ${PRESET_COLS} from presets where space_id = $1 and name = $2 for update`, [spaceId, name]);
  }
  async countActive(tenantId: string, spaceId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number }>("select count(*)::int as n from presets where space_id = $1 and status = 'active'", [spaceId]));
    return rows[0]!.n;
  }
  async maxRevision(tenantId: string, presetId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number }>('select coalesce(max(revision), 0)::int as n from preset_revisions where preset_id = $1', [presetId]));
    return rows[0]!.n;
  }
  async insertPreset(p: { id: string; tenantId: string; spaceId: string; name: string; currentRevisionId: string }): Promise<void> {
    await this.db.withTenant(p.tenantId, (tx) => tx.query('insert into presets (id, tenant_id, space_id, name, current_revision_id) values ($1,$2,$3,$4,$5)', [p.id, p.tenantId, p.spaceId, p.name, p.currentRevisionId]));
  }
  async insertRevision(r: NewRevision): Promise<void> {
    await this.db.withTenant(r.tenantId, (tx) =>
      tx.query(
        `insert into preset_revisions (id, tenant_id, space_id, preset_id, revision, title, description, instructions, tools, routes, content_hash, authored_by, approved_by, approval_fallback, source_draft_id)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [r.id, r.tenantId, r.spaceId, r.presetId, r.revision, r.content.title, r.content.description, r.content.instructions, r.content.tools, JSON.stringify(r.content.routes), hex(r.contentHash), r.authoredBy, r.approvedBy, r.approvalFallback, r.sourceDraftId],
      ),
    );
  }
  async setCurrentRevision(tenantId: string, presetId: string, revisionId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update presets set current_revision_id = $2, updated_at = now() where id = $1', [presetId, revisionId]));
  }
  async retire(tenantId: string, presetId: string, by: string, reason: string, endSessions: boolean): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query("update presets set status = 'retired', retired_at = now(), retired_by = $2, retire_reason = $3, end_sessions_requested = $4, updated_at = now() where id = $1", [presetId, by, reason, endSessions]),
    );
  }
  async requestEndSessions(tenantId: string, presetId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update presets set end_sessions_requested = true, updated_at = now() where id = $1', [presetId]));
  }

  private async revisions(tenantId: string, where: string, values: unknown[]): Promise<PresetRevisionRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<RevisionRow>(`${REVISION_SELECT} ${where}`, values));
    return rows.map(toRevision);
  }
  activeRevisions(tenantId: string, spaceId: string): Promise<PresetRevisionRecord[]> {
    return this.revisions(tenantId, "where p.space_id = $1 and p.status = 'active' and r.id = p.current_revision_id order by p.name", [spaceId]);
  }
  async currentByName(tenantId: string, spaceId: string, name: string): Promise<PresetRevisionRecord | undefined> {
    return (await this.revisions(tenantId, 'where p.space_id = $1 and p.name = $2 and r.id = p.current_revision_id', [spaceId, name]))[0];
  }
  listRevisions(tenantId: string, presetId: string): Promise<PresetRevisionRecord[]> {
    return this.revisions(tenantId, 'where r.preset_id = $1 order by r.revision desc', [presetId]);
  }
  async getRevision(tenantId: string, revisionId: string): Promise<PresetRevisionRecord | undefined> {
    return (await this.revisions(tenantId, 'where r.id = $1', [revisionId]))[0];
  }
  async statusForShare(tenantId: string, presetId: string): Promise<'active' | 'retired' | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ status: 'active' | 'retired' }>('select status from presets where id = $1 for share', [presetId]));
    return rows[0]?.status;
  }

  private async ids(tenantId: string, sql: string, values: unknown[] = []): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string }>(sql, values));
    return rows.map((r) => r.id);
  }
  sessionsOfPreset(tenantId: string, presetId: string): Promise<string[]> {
    return this.ids(tenantId, `select s.id from sessions s join preset_revisions r on r.tenant_id = s.tenant_id and r.id = s.preset_revision_id where r.preset_id = $1 and s.status in ${LIVE}`, [presetId]);
  }
  trialSessions(tenantId: string, f: { memberId?: string; spaceId?: string; draftId?: string }): Promise<string[]> {
    return this.ids(
      tenantId,
      `select id from sessions where preset_kind = 'draft' and status in ('starting', 'active')
          and ($1::uuid is null or member_id = $1) and ($2::uuid is null or space_id = $2) and ($3::uuid is null or preset_draft_id = $3)`,
      [f.memberId ?? null, f.spaceId ?? null, f.draftId ?? null],
    );
  }
  sessionsOfRetiredPresets(tenantId: string): Promise<string[]> {
    return this.ids(
      tenantId,
      `select s.id from sessions s
         join preset_revisions r on r.tenant_id = s.tenant_id and r.id = s.preset_revision_id
         join presets p on p.tenant_id = r.tenant_id and p.id = r.preset_id
        where p.end_sessions_requested and s.status in ('starting', 'active')`,
    );
  }
  trialSessionsAuthorLost(tenantId: string): Promise<string[]> {
    return this.ids(
      tenantId,
      `select s.id from sessions s
        where s.preset_kind = 'draft' and s.status in ('starting', 'active')
          and not exists (select 1 from space_members sm where sm.tenant_id = s.tenant_id and sm.space_id = s.space_id and sm.member_id = s.member_id
                            and sm.roles && array['developer', 'space_owner']::text[])`,
    );
  }
  trialSessionsWithoutDraft(tenantId: string): Promise<string[]> {
    return this.ids(tenantId, "select id from sessions where preset_kind = 'draft' and preset_draft_id is null and status in ('starting', 'active')");
  }
  async lockMemberTrials(tenantId: string, memberId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query("select pg_advisory_xact_lock(hashtextextended('guling-preset-trial:' || $1, 0))", [memberId]));
  }
  async endRequestedForRevision(tenantId: string, revisionId: string): Promise<boolean> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ e: boolean }>('select p.end_sessions_requested as e from preset_revisions r join presets p on p.tenant_id = r.tenant_id and p.id = r.preset_id where r.id = $1', [revisionId]),
    );
    return rows[0]?.e === true;
  }
  async sweepTenants(): Promise<string[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string }>('select tenant_id from preset_sweep_tenants()'));
    return rows.map((r) => r.tenant_id);
  }
  async presetDirsInUse(tenantId: string): Promise<{ spaceId: string; inUse: string[] }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ space_id: string; in_use: (string | null)[] }>(
        `select space_id, array_agg(case when status in ${LIVE} then member_id::text || '~p' || left(encode(preset_hash, 'hex'), 32) end) as in_use
           from sessions where preset_hash is not null and (status in ${LIVE} or updated_at > now() - interval '7 days') group by space_id`,
      ),
    );
    return rows.map((r) => ({ spaceId: r.space_id, inUse: r.in_use.filter((x): x is string => x !== null) }));
  }
}
