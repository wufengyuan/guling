// PostgreSQL plugin stores (spec 038, migration 0022). RLS applies to every call; calls inside a tenant transaction
// join it (ADR-0016). Hashes are stored as 32-byte bytea and exposed as lowercase hex.
import type { AssignmentRecord, AssignmentStatus, AssignmentStore, BundleIssue, CheckResult, PluginBundle, PluginDraftRecord, PluginDraftState, PluginManifestTool, PluginProblem, PluginRecord, PluginStatus, PluginStore, PluginVersionRecord, RunnerClass } from '@guling/core';
import { resultTooLarge } from '@guling/core';
import type { Database } from './pool.ts';

/** Spec 045 (security review L1): connector plugins of a space, capped (cap + 1 → 503 `result-too-large`). */
export const CONNECTOR_PLUGINS_CAP = 200;

const LIVE = "('starting', 'active', 'interrupted')";
const buf = (h: string) => Buffer.from(h, 'hex');
const hexOf = (b: Buffer | null) => (b === null ? null : b.toString('hex'));

interface PluginRow {
  id: string;
  tenant_id: string;
  space_id: string;
  name: string;
  title: string;
  description: string;
  author_id: string | null;
  status: PluginStatus;
  current_version_id: string | null;
  suspended_reason: string | null;
  created_at: Date;
  updated_at: Date;
  cv_version: number | null;
  cv_approved_at: Date | null;
}
const PLUGIN_SELECT = `select p.id, p.tenant_id, p.space_id, p.name, p.title, p.description, p.author_id, p.status, p.current_version_id,
  p.suspended_reason, p.created_at, p.updated_at, v.version as cv_version, v.approved_at as cv_approved_at
  from plugins p left join plugin_versions v on v.tenant_id = p.tenant_id and v.id = p.current_version_id`;
const toPlugin = (r: PluginRow): PluginRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  spaceId: r.space_id,
  name: r.name,
  title: r.title,
  description: r.description,
  authorId: r.author_id,
  status: r.status,
  currentVersionId: r.current_version_id,
  suspendedReason: r.suspended_reason,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  currentVersion: r.current_version_id === null || r.cv_version === null ? null : { id: r.current_version_id, version: r.cv_version, approvedAt: r.cv_approved_at! },
});

interface DraftRow {
  id: string;
  tenant_id: string;
  plugin_id: string;
  author_id: string;
  bundle: PluginBundle | null;
  bundle_hash: Buffer | null;
  state: PluginDraftState;
  check_status: PluginDraftRecord['checkStatus'];
  checked_bundle_hash: Buffer | null;
  check_manifest: PluginManifestTool[] | null;
  check_manifest_hash: Buffer | null;
  check_problems: PluginProblem[] | null;
  check_advisories: BundleIssue[] | null;
  checked_at: Date | null;
  submitted_at: Date | null;
  synthetic_only: boolean;
  review_note: string | null;
  updated_at: Date;
}
const DRAFT_COLS = 'id, tenant_id, plugin_id, author_id, bundle, bundle_hash, state, check_status, checked_bundle_hash, check_manifest, check_manifest_hash, check_problems, check_advisories, checked_at, submitted_at, synthetic_only, review_note, updated_at';
const toDraft = (r: DraftRow): PluginDraftRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  pluginId: r.plugin_id,
  authorId: r.author_id,
  bundle: r.bundle,
  bundleHash: hexOf(r.bundle_hash),
  state: r.state,
  checkStatus: r.check_status,
  checkedBundleHash: hexOf(r.checked_bundle_hash),
  checkManifest: r.check_manifest,
  checkManifestHash: hexOf(r.check_manifest_hash),
  checkProblems: r.check_problems ?? [],
  checkAdvisories: r.check_advisories ?? [],
  checkedAt: r.checked_at,
  submittedAt: r.submitted_at,
  syntheticOnly: r.synthetic_only,
  reviewNote: r.review_note,
  updatedAt: r.updated_at,
});

interface VersionRow {
  id: string;
  tenant_id: string;
  plugin_id: string;
  version: number;
  bundle: PluginBundle;
  bundle_hash: Buffer;
  manifest: PluginManifestTool[];
  manifest_hash: Buffer;
  author_id: string | null;
  approved_by: string | null;
  fallback: boolean;
  approved_at: Date;
}
const VERSION_COLS = 'id, tenant_id, plugin_id, version, bundle, bundle_hash, manifest, manifest_hash, author_id, approved_by, fallback, approved_at';
const toVersion = (r: VersionRow): PluginVersionRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  pluginId: r.plugin_id,
  version: r.version,
  bundle: r.bundle,
  bundleHash: r.bundle_hash.toString('hex'),
  manifest: r.manifest,
  manifestHash: r.manifest_hash.toString('hex'),
  authorId: r.author_id,
  approvedBy: r.approved_by,
  fallback: r.fallback,
  approvedAt: r.approved_at,
});

export class PgPluginStore implements PluginStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  private async plugins(tenantId: string, where: string, values: unknown[]): Promise<PluginRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<PluginRow>(`${PLUGIN_SELECT} ${where}`, values));
    return rows.map(toPlugin);
  }
  async listPlugins(tenantId: string, spaceId: string): Promise<PluginRecord[]> {
    const rows = await this.plugins(tenantId, `where p.space_id = $1 order by p.name limit ${CONNECTOR_PLUGINS_CAP + 1}`, [spaceId]);
    if (rows.length > CONNECTOR_PLUGINS_CAP) throw resultTooLarge();
    return rows;
  }
  async getPlugin(tenantId: string, pluginId: string): Promise<PluginRecord | undefined> {
    return (await this.plugins(tenantId, 'where p.id = $1', [pluginId]))[0];
  }
  async lockPlugin(tenantId: string, pluginId: string): Promise<PluginRecord | undefined> {
    return (await this.plugins(tenantId, 'where p.id = $1 for update of p', [pluginId]))[0];
  }
  async countPlugins(tenantId: string, spaceId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number }>("select count(*)::int as n from plugins where space_id = $1 and status <> 'retired'", [spaceId]));
    return rows[0]!.n;
  }
  async insertPlugin(p: { id: string; tenantId: string; spaceId: string; name: string; title: string; description: string; authorId: string; draftId: string }): Promise<boolean> {
    return this.db.withTenant(p.tenantId, async (tx) => {
      const { rowCount } = await tx.query(
        'insert into plugins (id, tenant_id, space_id, name, title, description, author_id) values ($1,$2,$3,$4,$5,$6,$7) on conflict (tenant_id, name) do nothing',
        [p.id, p.tenantId, p.spaceId, p.name, p.title, p.description, p.authorId],
      );
      if ((rowCount ?? 0) === 0) return false;
      await tx.query('insert into plugin_drafts (id, tenant_id, plugin_id, author_id) values ($1,$2,$3,$4)', [p.draftId, p.tenantId, p.id, p.authorId]);
      return true;
    });
  }
  async deletePlugin(tenantId: string, pluginId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from plugins where id = $1 and current_version_id is null', [pluginId]));
  }
  async setPluginStatus(tenantId: string, pluginId: string, status: PluginStatus, suspendedReason: string | null): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update plugins set status = $2, suspended_reason = $3, updated_at = now() where id = $1', [pluginId, status, status === 'suspended' ? suspendedReason : null]));
  }
  async setCurrentVersion(tenantId: string, pluginId: string, versionId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('update plugins set current_version_id = $2, updated_at = now() where id = $1', [pluginId, versionId]));
  }

  private async drafts(tenantId: string, sql: string, values: unknown[]): Promise<PluginDraftRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<DraftRow>(sql, values));
    return rows.map(toDraft);
  }
  async getDraft(tenantId: string, pluginId: string): Promise<PluginDraftRecord | undefined> {
    return (await this.drafts(tenantId, `select ${DRAFT_COLS} from plugin_drafts where plugin_id = $1`, [pluginId]))[0];
  }
  async lockDraft(tenantId: string, pluginId: string): Promise<PluginDraftRecord | undefined> {
    return (await this.drafts(tenantId, `select ${DRAFT_COLS} from plugin_drafts where plugin_id = $1 for update`, [pluginId]))[0];
  }
  async getDraftById(tenantId: string, draftId: string): Promise<PluginDraftRecord | undefined> {
    return (await this.drafts(tenantId, `select ${DRAFT_COLS} from plugin_drafts where id = $1`, [draftId]))[0];
  }
  async draftForShare(tenantId: string, draftId: string): Promise<{ bundleHash: string | null; state: PluginDraftState } | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ bundle_hash: Buffer | null; state: PluginDraftState }>('select bundle_hash, state from plugin_drafts where id = $1 for share', [draftId]));
    return rows[0] && { bundleHash: hexOf(rows[0].bundle_hash), state: rows[0].state };
  }
  async putBundle(tenantId: string, draftId: string, bundle: PluginBundle, bundleHash: string): Promise<PluginDraftRecord> {
    const rows = await this.drafts(
      tenantId,
      `update plugin_drafts set bundle = $2::jsonb, bundle_hash = $3, check_status = 'unchecked', checked_bundle_hash = null, check_manifest = null,
              check_manifest_hash = null, check_problems = null, check_advisories = null, checked_at = null, review_note = null, updated_at = now()
        where id = $1 and state = 'editing' returning ${DRAFT_COLS}`,
      [draftId, JSON.stringify(bundle), buf(bundleHash)],
    );
    return rows[0]!;
  }
  async setChecking(tenantId: string, draftId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query("update plugin_drafts set check_status = 'checking', updated_at = now() where id = $1 and state = 'editing'", [draftId]));
  }
  async writeCheck(tenantId: string, draftId: string, r: CheckResult): Promise<PluginDraftRecord> {
    const passed = r.status === 'passed';
    const rows = await this.drafts(
      tenantId,
      `update plugin_drafts set check_status = $2, checked_bundle_hash = $3, check_manifest = $4::jsonb, check_manifest_hash = $5,
              check_problems = $6::jsonb, check_advisories = $7::jsonb, checked_at = now(), updated_at = now()
        where id = $1 and state = 'editing' returning ${DRAFT_COLS}`,
      [draftId, r.status, buf(r.bundleHash), JSON.stringify(r.manifest), passed && r.manifestHash !== null ? buf(r.manifestHash) : null, JSON.stringify(r.problems), JSON.stringify(r.advisories)],
    );
    return rows[0]!;
  }
  async setDraftState(tenantId: string, draftId: string, s: { state: PluginDraftState; submittedAt?: Date | null; syntheticOnly?: boolean; reviewNote?: string | null }): Promise<PluginDraftRecord> {
    const rows = await this.drafts(
      tenantId,
      `update plugin_drafts set state = $2,
              submitted_at = case when $3 then $4::timestamptz else submitted_at end,
              synthetic_only = coalesce($5, synthetic_only),
              review_note = case when $6 then $7 else review_note end,
              updated_at = now()
        where id = $1 returning ${DRAFT_COLS}`,
      [draftId, s.state, s.submittedAt !== undefined, s.submittedAt ?? null, s.syntheticOnly ?? null, s.reviewNote !== undefined, s.reviewNote ?? null],
    );
    return rows[0]!;
  }
  submittedDrafts(tenantId: string, spaceId: string): Promise<PluginDraftRecord[]> {
    return this.drafts(tenantId, `select ${DRAFT_COLS.split(', ').map((c) => `d.${c}`).join(', ')} from plugin_drafts d join plugins p on p.tenant_id = d.tenant_id and p.id = d.plugin_id where p.space_id = $1 and d.state = 'submitted' order by d.submitted_at limit 200`, [spaceId]);
  }

  private async versions(tenantId: string, where: string, values: unknown[]): Promise<PluginVersionRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<VersionRow>(`select ${VERSION_COLS} from plugin_versions ${where}`, values));
    return rows.map(toVersion);
  }
  listVersions(tenantId: string, pluginId: string): Promise<PluginVersionRecord[]> {
    return this.versions(tenantId, 'where plugin_id = $1 order by version desc', [pluginId]);
  }
  async getVersion(tenantId: string, versionId: string): Promise<PluginVersionRecord | undefined> {
    return (await this.versions(tenantId, 'where id = $1', [versionId]))[0];
  }
  async maxVersion(tenantId: string, pluginId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ n: number }>('select coalesce(max(version), 0)::int as n from plugin_versions where plugin_id = $1', [pluginId]));
    return rows[0]!.n;
  }
  async insertVersion(v: Omit<PluginVersionRecord, 'approvedAt'>): Promise<PluginVersionRecord> {
    const { rows } = await this.db.withTenant(v.tenantId, (tx) =>
      tx.query<VersionRow>(
        `insert into plugin_versions (id, tenant_id, plugin_id, version, bundle, bundle_hash, manifest, manifest_hash, author_id, approved_by, fallback, approved_at)
         values ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8,$9,$10,$11, now()) returning ${VERSION_COLS}`,
        [v.id, v.tenantId, v.pluginId, v.version, JSON.stringify(v.bundle), buf(v.bundleHash), JSON.stringify(v.manifest), buf(v.manifestHash), v.authorId, v.approvedBy, v.fallback],
      ),
    );
    return toVersion(rows[0]!);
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
  private async ids(tenantId: string, sql: string, values: unknown[] = []): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string }>(sql, values));
    return rows.map((r) => r.id);
  }
  trialSessions(tenantId: string, filter: { pluginId?: string; memberId?: string; draftId?: string }): Promise<string[]> {
    return this.ids(
      tenantId,
      `select s.id from sessions s where s.plugin_drafts is not null and s.status in ${LIVE}
         and ($1::text is null or s.plugin_drafts @> jsonb_build_array(jsonb_build_object('pluginId', $1::text)))
         and ($2::uuid is null or s.member_id = $2)
         and ($3::text is null or s.plugin_drafts @> jsonb_build_array(jsonb_build_object('draftId', $3::text)))`,
      [filter.pluginId ?? null, filter.memberId ?? null, filter.draftId ?? null],
    );
  }
  trialSessionsAuthorLost(tenantId: string): Promise<string[]> {
    return this.ids(
      tenantId,
      `select s.id from sessions s
        where s.plugin_drafts is not null and s.status in ('starting', 'active')
          and not exists (select 1 from space_members sm where sm.tenant_id = s.tenant_id and sm.space_id = s.space_id and sm.member_id = s.member_id
                            and sm.roles && array['developer', 'space_owner']::text[])`,
    );
  }
}

interface AssignmentRow {
  runner_id: string;
  tenant_id: string;
  class: RunnerClass;
  plugin_id: string;
  draft_id: string | null;
  version_id: string | null;
  author_id: string | null;
  bundle_hash: Buffer;
  runner_instance: string | null;
  status: AssignmentStatus;
  reloads: number;
  reload_window_start: Date | null;
  assigned_at: Date;
  last_used_at: Date;
}
const ASSIGNMENT_COLS = 'runner_id, tenant_id, class, plugin_id, draft_id, version_id, author_id, bundle_hash, runner_instance, status, reloads, reload_window_start, assigned_at, last_used_at';
const toAssignment = (r: AssignmentRow): AssignmentRecord => ({
  runnerId: r.runner_id,
  tenantId: r.tenant_id,
  class: r.class,
  pluginId: r.plugin_id,
  draftId: r.draft_id,
  versionId: r.version_id,
  authorId: r.author_id,
  bundleHash: r.bundle_hash.toString('hex'),
  runnerInstance: r.runner_instance,
  status: r.status,
  reloads: r.reloads,
  reloadWindowStart: r.reload_window_start,
  assignedAt: r.assigned_at,
  lastUsedAt: r.last_used_at,
});

export class PgAssignmentStore implements AssignmentStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async claim(tenantId: string, cls: RunnerClass, candidates: readonly string[], a: { pluginId: string; draftId: string | null; versionId: string | null; authorId: string | null; bundleHash: string }): Promise<string | undefined> {
    if (candidates.length === 0) return undefined;
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string | null }>('select plugin_runner_claim($1, $2, $3, $4, $5, $6, $7) as id', [cls, [...candidates], a.pluginId, a.draftId, a.versionId, a.authorId, buf(a.bundleHash)]),
    );
    return rows[0]?.id ?? undefined;
  }
  async list(tenantId: string): Promise<AssignmentRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<AssignmentRow>(`select ${ASSIGNMENT_COLS} from plugin_runner_assignments order by runner_id`));
    return rows.map(toAssignment);
  }
  async get(tenantId: string, runnerId: string): Promise<AssignmentRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<AssignmentRow>(`select ${ASSIGNMENT_COLS} from plugin_runner_assignments where runner_id = $1`, [runnerId]));
    return rows[0] && toAssignment(rows[0]);
  }
  async update(tenantId: string, runnerId: string, u: { status?: AssignmentStatus; runnerInstance?: string | null; reloads?: number; reloadWindowStart?: Date | null; touch?: boolean }): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update plugin_runner_assignments set
           status = coalesce($2, status),
           runner_instance = case when $3 then $4 else runner_instance end,
           reloads = coalesce($5, reloads),
           reload_window_start = case when $6 then $7::timestamptz else reload_window_start end,
           last_used_at = case when $8 then now() else last_used_at end
         where runner_id = $1`,
        [runnerId, u.status ?? null, u.runnerInstance !== undefined, u.runnerInstance ?? null, u.reloads ?? null, u.reloadWindowStart !== undefined, u.reloadWindowStart ?? null, u.touch === true],
      ),
    );
  }
  async delete(tenantId: string, runnerId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from plugin_runner_assignments where runner_id = $1', [runnerId]));
  }
  async sweepTenants(): Promise<string[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string }>('select tenant_id from plugin_sweep_tenants()'));
    return rows.map((r) => r.tenant_id);
  }
  async publishedPlugins(tenantId: string): Promise<{ pluginId: string; versionId: string; bundleHash: string; manifestHash: string }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ plugin_id: string; version_id: string; bundle_hash: Buffer; manifest_hash: Buffer }>(
        "select p.id as plugin_id, v.id as version_id, v.bundle_hash, v.manifest_hash from plugins p join plugin_versions v on v.tenant_id = p.tenant_id and v.id = p.current_version_id where p.status = 'active'",
      ),
    );
    return rows.map((r) => ({ pluginId: r.plugin_id, versionId: r.version_id, bundleHash: r.bundle_hash.toString('hex'), manifestHash: r.manifest_hash.toString('hex') }));
  }
  async sessionsUsing(tenantId: string, runnerId: string): Promise<number> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ n: number }>(`select count(*)::int as n from sessions where plugin_drafts @> jsonb_build_array(jsonb_build_object('runnerId', $1::text)) and status in ${LIVE}`, [runnerId]),
    );
    return rows[0]!.n;
  }
}

/** One row of `plugin_catalog_assignments()` (data-plane role; every tenant, ids and hashes only). */
export interface CatalogAssignment {
  runnerId: string;
  tenantId: string;
  spaceId: string;
  class: RunnerClass;
  pluginId: string;
  pluginName: string;
  draftId: string | null;
  versionId: string | null;
  authorId: string | null;
  bundleHash: string;
  /** Expected manifest hash: approved (production) or passed check (trial); null while a check runs. */
  manifestHash: string | null;
  runnerInstance: string | null;
  status: AssignmentStatus;
}

export class PgPluginCatalogSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  /** Security review M1: a failed post-call verify marks the assignment `restarted` (the server's poll recycles it). */
  async markAnomalous(runnerId: string, runnerInstance: string | null): Promise<void> {
    await this.db.platformQuery('select plugin_runner_mark_anomalous($1, $2)', [runnerId, runnerInstance]);
  }
  async assignments(): Promise<CatalogAssignment[]> {
    const { rows } = await this.db.platformQuery<{
      runner_id: string;
      tenant_id: string;
      space_id: string;
      class: RunnerClass;
      plugin_id: string;
      plugin_name: string;
      draft_id: string | null;
      version_id: string | null;
      author_id: string | null;
      bundle_hash: Buffer;
      manifest_hash: Buffer | null;
      runner_instance: string | null;
      status: AssignmentStatus;
    }>('select runner_id, tenant_id, space_id, class, plugin_id, plugin_name, draft_id, version_id, author_id, bundle_hash, manifest_hash, runner_instance, status from plugin_catalog_assignments()', []);
    return rows.map((r) => ({
      runnerId: r.runner_id,
      tenantId: r.tenant_id,
      spaceId: r.space_id,
      class: r.class,
      pluginId: r.plugin_id,
      pluginName: r.plugin_name,
      draftId: r.draft_id,
      versionId: r.version_id,
      authorId: r.author_id,
      bundleHash: r.bundle_hash.toString('hex'),
      manifestHash: hexOf(r.manifest_hash),
      runnerInstance: r.runner_instance,
      status: r.status,
    }));
  }
}
