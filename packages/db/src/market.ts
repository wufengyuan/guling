// Plugin market repositories (spec 041, migration 0025). `PgTenantMarketRepository`: tenant tables under RLS (every
// call joins the ambient tenant transaction). `PgPlatformMarketRepository` and `PgIntakeRepository`: the platform
// tables only through definer functions — `guling_app` holds no table privilege on them (R122; the docs-gate keeps the
// platform function names to this file, installs.ts, the intake worker and the revocation module). Hashes are 32-byte
// bytea in the database and lowercase hex here.
import { DomainError, resultTooLarge, type CatalogVersion, type ClaimedVersion, type EntryInput, type IntakeRepository, type IntakeResult, type MarketSource, type PackageDecision, type PackageDecisionStatus, type PendingIntake, type PlatformMarketRepository, type PlatformReviewTrialRef, type PlatformReviewTrialTarget, type TenantMarketRepository, type Triple, type VersionContent, type VersionMeta } from '@guling/core';
import type { Database, Tx } from './pool.ts';

export const REVIEWER_CANDIDATES_CAP = 100;

const buf = (h: string) => Buffer.from(h, 'hex');

const CODES: Record<string, [ConstructorParameters<typeof DomainError>[0], string]> = {
  'state-conflict': ['conflict', '版本状态不允许该操作'],
  'reviewer-invalid': ['invalid', '审核人不符合要求'],
  'version-not-found': ['not-found', '插件版本不存在'],
  'entry-not-found': ['not-found', '插件条目不存在'],
  'archive-sha-mismatch': ['conflict', '归档杂凑与版本不一致'],
  'version-not-installable': ['conflict', '该版本不可安装'],
  'package-not-public': ['invalid', '该包不在公共注册表记录中，不能作决定'],
  'request-mismatch': ['invalid', '豁免须与请求的命中清单完全一致'],
  'decision-not-found': ['not-found', '包决定不存在'],
  'registry-record-conflict': ['conflict', '公共注册表记录与已有记录的完整性值不一致'],
  'request-not-found': ['not-found', '撤回请求不存在或已处理'],
  'market-forbidden': ['forbidden', '无权执行该市场操作'],
};

/** Maps the definer functions' and guards' raised codes to typed domain errors; anything else propagates. */
export function marketError(error: unknown): unknown {
  const e = error as { code?: string; message?: string; constraint?: string };
  if (e.code === '42501') return new DomainError('forbidden', '无权执行该市场操作', { publicCode: 'market-forbidden', cause: error });
  if (e.code === 'P0001' && e.message !== undefined && CODES[e.message] !== undefined) {
    const [kind, text] = CODES[e.message]!;
    return new DomainError(kind, text, { publicCode: e.message, cause: error });
  }
  if (e.code === '23505') {
    if (e.constraint === 'market_entries_tenant_id_package_name_key') return new DomainError('conflict', '本单位市场已有同根包名的条目', { publicCode: 'entry-exists', cause: error });
    if (e.constraint === 'market_versions_live_version' || e.constraint === 'platform_plugin_versions_live_version') return new DomainError('conflict', '该条目已有同一版本号的版本', { publicCode: 'version-exists', cause: error });
    if (e.constraint?.startsWith('plugin_installs_tenant_id_kind_scope') === true) return new DomainError('conflict', '该范围已安装同名插件', { publicCode: 'package-name-installed', cause: error });
    if (e.constraint === 'plugin_package_decisions_live') return new DomainError('conflict', '已有相同的包决定', { publicCode: 'decision-exists', cause: error });
  }
  return error;
}

async function q<R extends object>(tx: Tx, sql: string, values: unknown[]): Promise<R[]> {
  try {
    return (await tx.query(sql, values)).rows as R[];
  } catch (error) {
    throw marketError(error);
  }
}

interface MetaRow {
  version_id: string;
  entry_id: string;
  entry_title: string;
  package_name: string;
  version: string | null;
  state: VersionMeta['state'];
  reject_code: string | null;
  install_suspended: boolean;
  submitted_by: string;
  reviewer_id: string | null;
  fallback_review?: boolean;
  origin?: string | null;
  source_review_tainted?: boolean;
  created_at: Date;
  decided_at: Date | null;
  archive_sha256: Buffer;
  tenant_id?: string;
}
const toMeta = (source: MarketSource, r: MetaRow): VersionMeta => ({
  source, versionId: r.version_id, entryId: r.entry_id, entryTitle: r.entry_title, packageName: r.package_name, version: r.version, state: r.state, rejectCode: r.reject_code,
  installSuspended: r.install_suspended, submittedBy: r.submitted_by, reviewerId: r.reviewer_id, fallbackReview: r.fallback_review === true, createdAt: r.created_at, decidedAt: r.decided_at,
  sha256: r.archive_sha256.toString('hex'), ...(r.tenant_id === undefined ? {} : { tenantId: r.tenant_id }),
  ...(r.origin === undefined || r.origin === null ? {} : { origin: r.origin as NonNullable<VersionMeta['origin']> }),
  ...(r.source_review_tainted === undefined ? {} : { sourceReviewTainted: r.source_review_tainted }),
});

const TENANT_META = `select v.id as version_id, e.id as entry_id, e.title as entry_title, e.package_name, v.version, v.state, v.reject_code, v.install_suspended,
  v.submitted_by, v.reviewer_id, v.fallback_review, v.created_at, v.decided_at, v.archive_sha256, v.origin, v.source_review_tainted
  from market_versions v join market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id`;

interface ContentRow {
  intake: Record<string, unknown> | null;
  files: VersionContent['files'] | null;
  packages: VersionContent['packages'] | null;
  reference_rows: VersionContent['referenceRows'] | null;
  kernel_versions: string[] | null;
}
const toContent = (r: ContentRow, promotion?: Record<string, unknown> | null): VersionContent => ({
  intake: r.intake ?? {}, files: r.files ?? [], packages: r.packages ?? [], referenceRows: r.reference_rows ?? {}, kernelVersions: r.kernel_versions ?? [], ...(promotion === undefined ? {} : { promotion }),
});

interface CatalogRow {
  fallback_review?: boolean;
  entry_id: string;
  package_name: string;
  title: string;
  description: string;
  categories: string[];
  labels: string[];
  author_label: string | null;
  version_id: string;
  version: string;
  state: CatalogVersion['state'];
  archive_sha256: Buffer;
  install_suspended: boolean;
  kernel_versions: string[];
  executable_static: boolean | null;
  has_skills: boolean | null;
  skills: { name: string; description: string }[] | null;
  categories_detected: string[];
  packages: CatalogVersion['packages'] | null;
  reference_rows: CatalogVersion['referenceRows'] | null;
  readme: string | null;
  icon: Buffer | null;
  icon_type: 'png' | 'svg' | null;
  reviewer_id: string | null;
  decided_at: Date | null;
  published_at: Date | null;
  hints: string[] | null;
  blocked: boolean;
  kind: 'dsh' | 'data';
  mcp_servers: CatalogVersion['mcpServers'] | null;
  data_declaration: unknown;
  data_admitted_kernels: string[] | null;
}
const toCatalog = (source: MarketSource, r: CatalogRow): CatalogVersion => ({
  source, entryId: r.entry_id, packageName: r.package_name, title: r.title, description: r.description, categories: r.categories, labels: r.labels, authorLabel: r.author_label,
  versionId: r.version_id, version: r.version, state: r.state, sha256: r.archive_sha256.toString('hex'), installSuspended: r.install_suspended, kernelVersions: r.kernel_versions,
  executable: r.executable_static !== false, hasSkills: r.has_skills === true, skills: r.skills ?? [], contentKinds: r.categories_detected, packages: r.packages ?? [], referenceRows: r.reference_rows ?? {},
  readme: r.readme, icon: r.icon === null || r.icon_type === null ? null : { type: r.icon_type, base64: r.icon.toString('base64') }, reviewerId: r.reviewer_id, decidedAt: r.decided_at, publishedAt: r.published_at,
  blocked: r.blocked, hints: r.hints ?? [], ...(r.fallback_review === true ? { fallbackReview: true } : {}),
  kind: r.kind ?? 'dsh', mcpServers: r.mcp_servers ?? {}, ...(r.data_declaration === null || r.data_declaration === undefined ? {} : { dataDeclaration: r.data_declaration }), ...(r.data_admitted_kernels ? { dataAdmittedKernels: r.data_admitted_kernels } : {}),
});

const join = (chunks: { data: Buffer }[]) => Buffer.concat(chunks.map((c) => c.data));

const hexOf = (rows: { s: Buffer }[]) => rows.map((r) => r.s.toString('hex'));

export class PgTenantMarketRepository implements TenantMarketRepository {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  private run<R extends object>(tenantId: string, sql: string, values: unknown[]): Promise<R[]> {
    return this.db.withTenant(tenantId, (tx) => q<R>(tx, sql, values));
  }

  async createEntry(tenantId: string, id: string, actor: string, e: EntryInput): Promise<void> {
    await this.run(tenantId, `insert into market_entries (id, tenant_id, package_name, title, description, categories, labels, kind, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, tenantId, e.packageName, e.title, e.description, e.categories, e.labels, e.kind, actor]);
  }

  async entry(tenantId: string, entryId: string) {
    const r = await this.run<{ id: string; package_name: string; title: string; status: string }>(tenantId, 'select id, package_name, title, status from market_entries where id = $1', [entryId]);
    return r[0] === undefined ? undefined : { id: r[0].id, packageName: r[0].package_name, title: r[0].title, status: r[0].status };
  }

  async versionBySha(tenantId: string, sha256: string): Promise<VersionMeta | undefined> {
    const r = await this.run<MetaRow & Record<string, unknown>>(tenantId, `${TENANT_META} where v.archive_sha256 = $1`, [buf(sha256)]);
    return r[0] === undefined ? undefined : toMeta('tenant', r[0]);
  }

  async insertVersion(tenantId: string, v: { id: string; entryId: string; sha256: string; bytes: number; submittedBy: string }, chunks: readonly Buffer[]): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      await q(tx, 'insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, $5, $6)', [v.id, tenantId, v.entryId, buf(v.sha256), v.bytes, v.submittedBy]);
      for (const [seq, data] of chunks.entries()) await q(tx, 'insert into market_archive_chunks (tenant_id, archive_sha256, seq, data) values ($1, $2, $3, $4)', [tenantId, buf(v.sha256), seq, data]);
    });
  }

  /** `null` = the opaque platform fallback (spec 045: a platform admin is never named by member id). */
  async assignReviewer(tenantId: string, actor: string, versionId: string, reviewerId: string | null): Promise<boolean> {
    const r = await this.run<{ f: boolean }>(tenantId, 'select market_assign_reviewer($1, $2, $3) as f', [actor, versionId, reviewerId]);
    return r[0]!.f;
  }

  async versions(tenantId: string, state?: string): Promise<VersionMeta[]> {
    const r = await this.run<MetaRow & Record<string, unknown>>(tenantId, `${TENANT_META} where ($1::text is null or v.state = $1) order by v.created_at desc limit 501`, [state ?? null]);
    return r.map((x) => toMeta('tenant', x));
  }

  async version(tenantId: string, versionId: string) {
    const r = await this.run<MetaRow & ContentRow & { promoted_version_id: string | null }>(tenantId, `select m.*, v.intake, v.files, v.packages, v.reference_rows, v.kernel_versions, v.promoted_version_id
      from (${TENANT_META} where v.id = $1) m join market_versions v on v.id = m.version_id`, [versionId]);
    if (r[0] === undefined) return undefined;
    return { ...toMeta('tenant', r[0]), content: toContent(r[0]), promotedVersionId: r[0].promoted_version_id };
  }

  async archive(tenantId: string, sha256: string): Promise<Buffer> {
    return join(await this.run<{ data: Buffer }>(tenantId, 'select data from market_archive_chunks where archive_sha256 = $1 order by seq', [buf(sha256)]));
  }

  async decide(tenantId: string, versionId: string, actor: string, decision: 'approve' | 'return', comment: string | null): Promise<void> {
    await this.run(tenantId, decision === 'approve'
      ? `update market_versions set state = 'published', decided_by = $2, decided_at = now(), published_at = now() where id = $1`
      : `update market_versions set state = 'returned', decided_by = $2, decided_at = now(), decision_comment = $3 where id = $1`, decision === 'approve' ? [versionId, actor] : [versionId, actor, comment]);
  }

  async recheck(tenantId: string, versionId: string) {
    const r = await this.run<{ state: string; reject_code: string | null }>(tenantId, `with o as (select state, reject_code from market_versions where id = $1 for update)
      update market_versions v set state = 'checking', reject_code = null, intake_started_at = null, intake_attempts = 0 from o where v.id = $1 returning o.state, o.reject_code`, [versionId]);
    if (r[0] === undefined) throw new DomainError('not-found', '插件版本不存在', { publicCode: 'version-not-found' });
    return { fromState: r[0].state, rejectCode: r[0].reject_code };
  }

  async withdraw(tenantId: string, versionId: string, actor: string, reason: string, security: boolean) {
    return this.db.withTenant(tenantId, async (tx) => {
      const [v] = await q<{ archive_sha256: Buffer; state: string }>(tx, 'select archive_sha256, state from market_versions where id = $1 for update', [versionId]);
      if (v === undefined) throw new DomainError('not-found', '插件版本不存在', { publicCode: 'version-not-found' });
      if (security) {
        await q(tx, `update market_versions set state = 'revoked', revoked_at = now(), withdrawn_by = coalesce(withdrawn_by, $2), withdrawn_at = coalesce(withdrawn_at, now()), withdrawn_reason = coalesce(withdrawn_reason, $3) where id = $1`, [versionId, actor, reason]);
        await q(tx, 'insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4) on conflict do nothing', [tenantId, v.archive_sha256, versionId, actor]);
        await q(tx, 'select platform_revocation_request($1)', [v.archive_sha256]);
      } else {
        await q(tx, `update market_versions set state = 'withdrawn', withdrawn_by = $2, withdrawn_at = now(), withdrawn_reason = $3 where id = $1`, [versionId, actor, reason]);
      }
      return { sha256: v.archive_sha256.toString('hex'), fromState: v.state };
    });
  }

  async promote(tenantId: string, actor: string, versionId: string, attribution: 'neutral' | 'tenant', platformVersionId: string) {
    const r = await this.run<{ platform_version_id: string; entry_id: string; created: boolean }>(tenantId, 'select * from market_platform_promote($1, $2, $3, $4)', [actor, versionId, attribution, platformVersionId]);
    return { platformVersionId: r[0]!.platform_version_id, entryId: r[0]!.entry_id, created: r[0]!.created };
  }

  async lock(keys: readonly bigint[]): Promise<void> {
    await this.db.withPlatform(async (tx) => {
      for (const k of keys) await tx.query('select pg_advisory_xact_lock($1)', [k.toString()]);
    });
  }

  async openingConflicts(tenantId: string, entryId: string): Promise<string[]> {
    return (await this.run<{ c: string[] }>(tenantId, 'select market_opening_conflicts($1) as c', [entryId]))[0]!.c;
  }

  async open(tenantId: string, id: string, actor: string, entryId: string | null): Promise<string> {
    await this.run(tenantId, 'insert into platform_entry_openings (id, tenant_id, entry_id, opened_by) values ($1, $2, $3, $4)', [id, tenantId, entryId, actor]).catch((error: unknown) => {
      if ((error as { cause?: { code?: string } }).cause?.code === '23505' || (error as { code?: string }).code === '23505') throw new DomainError('conflict', '该平台条目已开放', { publicCode: 'already-opened' });
      throw error;
    });
    return id;
  }

  async blockEntry(tenantId: string, entryId: string, conflicts: readonly string[]): Promise<void> {
    await this.run(tenantId, 'select market_block_entry($1, $2)', [entryId, [...conflicts]]);
  }

  async close(tenantId: string, openingId: string) {
    const r = await this.run<{ entry_id: string | null }>(tenantId, 'delete from platform_entry_openings where id = $1 returning entry_id', [openingId]);
    return r[0] === undefined ? undefined : { entryId: r[0].entry_id };
  }

  async platformOffer(tenantId: string, actor: string) {
    const r = await this.run<{ entry_id: string; package_name: string; title: string; description: string; categories: string[]; labels: string[]; author_label: string; latest_version: string | null; updated_at: Date; opening_id: string | null; blocked: { versionId: string; conflicts: string[] }[] }>(tenantId, 'select * from market_platform_offer($1)', [actor]);
    return r.map((x) => ({ entryId: x.entry_id, packageName: x.package_name, title: x.title, description: x.description, categories: x.categories, labels: x.labels, authorLabel: x.author_label, latestVersion: x.latest_version, updatedAt: x.updated_at, openingId: x.opening_id, blocked: x.blocked }));
  }

  async openAllId(tenantId: string): Promise<string | null> {
    return (await this.run<{ id: string }>(tenantId, 'select id from platform_entry_openings where entry_id is null', []))[0]?.id ?? null;
  }

  async catalog(tenantId: string): Promise<CatalogVersion[]> {
    const tenant = await this.run<CatalogRow>(tenantId, `select e.id as entry_id, e.package_name, e.title, e.description, e.categories, e.labels, null::text as author_label,
        v.id as version_id, v.version, v.state, v.archive_sha256, v.install_suspended, v.kernel_versions, v.executable_static, v.has_skills, v.skills, v.categories_detected,
        v.packages, v.reference_rows, v.readme, v.icon, v.icon_type, v.reviewer_id, v.fallback_review, v.decided_at, v.published_at,
        array(select distinct h->>'kind' from jsonb_array_elements(coalesce(v.intake->'hints', '[]'::jsonb)) h order by 1) as hints, false as blocked,
        e.kind, v.mcp_servers, v.data_declaration, v.data_admitted_kernels
      from market_versions v join market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id
      where e.status = 'active' and v.state in ('published', 'withdrawn', 'revoked')`, []);
    const platform = await this.run<CatalogRow>(tenantId, 'select * from market_platform_catalog()', []);
    return [...tenant.map((r) => toCatalog('tenant', r)), ...platform.map((r) => toCatalog('platform', r))];
  }

  // ── Spec 043 AC10: authored submissions (run inside the author's member transaction) ──

  async entryByPackage(tenantId: string, packageName: string): Promise<{ id: string; authorMemberId: string | null; status: string } | undefined> {
    const r = await this.run<{ id: string; author_member_id: string | null; status: string }>(tenantId, 'select id, author_member_id, status from market_entries where lower(package_name) = lower($1)', [packageName]);
    return r[0] === undefined ? undefined : { id: r[0].id, authorMemberId: r[0].author_member_id, status: r[0].status };
  }

  /** A new entry with the author (the trigger accepts it only inside that member's transaction). */
  async createAuthoredEntry(tenantId: string, id: string, author: string, e: EntryInput): Promise<void> {
    await this.run(tenantId, `insert into market_entries (id, tenant_id, package_name, title, description, categories, labels, kind, created_by, author_member_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
      [id, tenantId, e.packageName, e.title, e.description, e.categories, e.labels, e.kind, author]);
  }

  async insertAuthoredVersion(tenantId: string, v: { id: string; entryId: string; sha256: string; bytes: number; submittedBy: string; draftId: string }, chunks: readonly Buffer[]): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      // Spec 049 AC4: the draft's review taint is copied (inside the author's member transaction the draft row is visible; the
      // origin guard refuses a version that drops it).
      await q(tx, "insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id, source_review_tainted) values ($1, $2, $3, $4, $5, $6, 'authoring', $7, coalesce((select d.review_tainted from authoring_drafts d where d.id = $7), false))", [v.id, tenantId, v.entryId, buf(v.sha256), v.bytes, v.submittedBy, v.draftId]);
      for (const [seq, data] of chunks.entries()) await q(tx, 'insert into market_archive_chunks (tenant_id, archive_sha256, seq, data) values ($1, $2, $3, $4) on conflict do nothing', [tenantId, buf(v.sha256), seq, data]);
    });
  }

  /** `market_assign_reviewer` by the author; `null` = the opaque platform fallback (the database chooses). */
  async assignReviewerAsAuthor(tenantId: string, actor: string, versionId: string, reviewerId: string | null): Promise<boolean> {
    const r = await this.run<{ f: boolean }>(tenantId, 'select market_assign_reviewer($1, $2, $3) as f', [actor, versionId, reviewerId]);
    return r[0]!.f;
  }

  /** Active tenant admins other than `memberId` (ids and display names only). */
  async reviewerCandidates(tenantId: string, memberId: string): Promise<{ id: string; displayName: string }[]> {
    // Spec 045 (security review L1): capped, never truncated (cap + 1 → 503 `result-too-large`).
    const r = await this.run<{ id: string; display_name: string }>(tenantId, `select id, display_name from members where status = 'active' and 'tenant_admin' = any(tenant_roles) and id <> $1 order by display_name limit ${REVIEWER_CANDIDATES_CAP + 1}`, [memberId]);
    if (r.length > REVIEWER_CANDIDATES_CAP) throw resultTooLarge();
    return r.map((x) => ({ id: x.id, displayName: x.display_name }));
  }

  /** The member's own authored versions (metadata). */
  async authoredVersions(tenantId: string, memberId: string): Promise<VersionMeta[]> {
    const r = await this.run<MetaRow & Record<string, unknown>>(tenantId, `${TENANT_META} where v.submitted_by = $1 and v.origin = 'authoring' order by v.created_at desc limit 200`, [memberId]);
    return r.map((x) => toMeta('tenant', x));
  }

  /** Open (non-terminal) authored submissions of a member (AUTHORING_OPEN_SUBMISSIONS_MAX). */
  async openAuthoredCount(tenantId: string, memberId: string): Promise<number> {
    const r = await this.run<{ n: string }>(tenantId, "select count(*)::text n from market_versions where submitted_by = $1 and origin = 'authoring' and state in ('checking', 'needs-decision', 'pending-review')", [memberId]);
    return Number(r[0]!.n);
  }

  async otherTenantAdmins(tenantId: string, memberId: string): Promise<number> {
    const r = await this.run<{ n: string }>(tenantId, "select count(*)::text as n from members where status = 'active' and 'tenant_admin' = any(tenant_roles) and id <> $1", [memberId]);
    return Number(r[0]!.n);
  }

  /**
   * Spec 043 AC9 facts for the draft rebuild exemption: hashes known to the market — this tenant's versions, platform versions
   * in any state and this tenant's review trial rows (spec 049 AC4: one definer function, not limited by the member RLS) —
   * and revoked hashes. Any failure: every hash counts as both (no exemption).
   */
  async exemptionFacts(tenantId: string, shas: readonly string[]): Promise<{ market: ReadonlySet<string>; security: ReadonlySet<string> }> {
    if (shas.length === 0) return { market: new Set(), security: new Set() };
    const bufs = shas.map(buf);
    try {
      const market = hexOf(await this.run<{ s: Buffer }>(tenantId, 'select s from market_platform_exemption_shas($1::bytea[]) s', [bufs]));
      return { market: new Set(market), security: await this.revokedShas(tenantId, shas) };
    } catch {
      return { market: new Set(shas), security: new Set(shas) };
    }
  }

  async revokedShas(tenantId: string, shas: readonly string[]): Promise<Set<string>> {
    if (shas.length === 0) return new Set();
    const r = await this.run<{ s: Buffer }>(tenantId, 'select s from market_revoked_shas($1::bytea[]) s', [shas.map(buf)]);
    return new Set(r.map((x) => x.s.toString('hex')));
  }

  /** Spec 042 AC10: a recorded SKILL.md body through `market_skill_body` (visibility and revocation checked there). */
  async skillBody(tenantId: string, sha256: string, name: string): Promise<string | null> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const r = await this.run<{ b: string | null }>(tenantId, 'select market_skill_body($1, $2) as b', [buf(sha256), name]);
    return r[0]?.b ?? null;
  }

  /** Spec 051 (security review M1): whether the archive is still in the instance's current generation and visible. */
  async pluginAppVisible(tenantId: string, instanceId: string, sha256: string): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return false;
    const r = await this.run<{ v: boolean }>(tenantId, 'select plugin_app_visible($1, $2) as v', [instanceId, sha256]);
    return r[0]?.v === true;
  }

  /** Spec 051: an archive of the instance's current generation, still visible to the tenant (`plugin_app_archive`). */
  async pluginAppArchive(tenantId: string, instanceId: string, sha256: string): Promise<Buffer | null> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const r = await this.run<{ a: Buffer | null }>(tenantId, 'select plugin_app_archive($1, $2) as a', [instanceId, sha256]);
    return r[0]?.a ?? null;
  }

  /** Spec 053: the file list of an archive in a personal instance's current generation, visible to the tenant (`plugin_fork_files`). */
  async pluginForkFiles(tenantId: string, instanceId: string, sha256: string): Promise<{ package: string; version: string; path: string; size: number; sha256: string }[] | null> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const r = await this.run<{ f: unknown }>(tenantId, 'select plugin_fork_files($1, $2) as f', [instanceId, sha256]);
    const f = r[0]?.f;
    if (!Array.isArray(f)) return null;
    return f.filter((x): x is { package: string; version: string; path: string; size: number; sha256: string } => x !== null && typeof x === 'object' && typeof x.package === 'string' && typeof x.version === 'string' && typeof x.path === 'string' && typeof x.size === 'number' && typeof x.sha256 === 'string');
  }

  /** Spec 051 revision: the member's drafts in an authoring instance's current generation (`plugin_app_drafts`). */
  async pluginAppDrafts(tenantId: string, instanceId: string): Promise<{ sha256: string; rootName: string | null; rootVersion: string | null; hints: string[] }[]> {
    const r = await this.run<{ sha256: string; root_name: string | null; root_version: string | null; hints: unknown }>(tenantId, 'select * from plugin_app_drafts($1)', [instanceId]);
    return r.map((x) => ({ sha256: x.sha256, rootName: x.root_name, rootVersion: x.root_version, hints: Array.isArray(x.hints) ? x.hints.filter((h): h is string => typeof h === 'string') : [] }));
  }
}

const PLATFORM_META = (r: Record<string, unknown>) => toMeta('platform', r as unknown as MetaRow);

export class PgPlatformMarketRepository implements PlatformMarketRepository {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  /** Joins an ambient tenant transaction when open (platform actions audit in the actor's chain), else its own. */
  private run<R extends object>(sql: string, values: unknown[]): Promise<R[]> {
    return this.db.withPlatform((tx) => q<R>(tx, sql, values));
  }

  async ensureEntry(actor: string, e: EntryInput & { source?: 'guling' | 'promotion' }) {
    const r = await this.run<{ entry_id: string; created: boolean }>('select * from platform_market_ensure_entry($1, $2)', [actor, JSON.stringify(e)]);
    return { entryId: r[0]!.entry_id, created: r[0]!.created };
  }

  async importVersion(actor: string, v: { entryId: string; versionId: string; sha256: string; bytes: number; reviewerId: string }, chunks: readonly Buffer[]) {
    return this.db.withPlatform(async (tx) => {
      const [r] = await q<{ version_id: string; created: boolean }>(tx, 'select * from platform_market_import_version($1, $2, $3, $4, $5, $6)', [actor, v.entryId, v.versionId, buf(v.sha256), v.bytes, v.reviewerId]);
      if (r!.created) for (const [seq, data] of chunks.entries()) await q(tx, 'select platform_market_put_chunk($1, $2, $3, $4)', [actor, buf(v.sha256), seq, data]);
      return { versionId: r!.version_id, created: r!.created };
    });
  }

  async assignReviewer(actor: string, versionId: string, reviewerId: string) {
    return (await this.run<{ f: string | null }>('select platform_market_assign_reviewer($1, $2, $3) as f', [actor, versionId, reviewerId]))[0]!.f;
  }

  async decide(actor: string, versionId: string, decision: 'approve' | 'return', sha256: string, comment: string | null) {
    const r = await this.run<{ entry_id: string; blocked_tenant: string | null; conflicts: string[] | null }>('select * from platform_market_decide($1, $2, $3, $4, $5)', [actor, versionId, decision, buf(sha256), comment]);
    return { entryId: r[0]!.entry_id, blocked: r.filter((x) => x.blocked_tenant !== null).map((x) => ({ tenantId: x.blocked_tenant!, conflicts: x.conflicts ?? [] })) };
  }

  async openingTenants(entryId: string): Promise<string[]> {
    return (await this.run<{ t: string }>('select t from market_opening_tenants($1) t', [entryId])).map((x) => x.t);
  }

  async entryOfVersion(actor: string, versionId: string) {
    return (await this.run<{ entry_id: string }>('select entry_id from platform_market_version($1, $2)', [actor, versionId]))[0]?.entry_id;
  }

  async withdraw(actor: string, versionId: string, reason: string, security: boolean) {
    // Spec 021 review M1 (0033): no reason digest in the tenantless platform table.
    const r = await this.run<{ archive_sha256: Buffer; entry_id: string; from_state: string }>('select * from platform_market_withdraw($1, $2, $3, $4)', [actor, versionId, reason, security]);
    return { sha256: r[0]!.archive_sha256.toString('hex'), entryId: r[0]!.entry_id, fromState: r[0]!.from_state };
  }

  async recheck(actor: string, versionId: string) {
    const r = await this.run<{ from_state: string; reject_code: string | null }>('select * from platform_market_recheck($1, $2)', [actor, versionId]);
    return { fromState: r[0]!.from_state, rejectCode: r[0]!.reject_code };
  }

  async versions(actor: string, state?: string): Promise<VersionMeta[]> {
    return (await this.run<Record<string, unknown>>('select * from platform_market_versions($1, $2)', [actor, state ?? null])).map(PLATFORM_META);
  }

  async version(actor: string, versionId: string) {
    const r = await this.run<MetaRow & ContentRow & { content_visible: boolean; promotion: Record<string, unknown> | null }>('select * from platform_market_version($1, $2)', [actor, versionId]);
    if (r[0] === undefined) return undefined;
    return { ...toMeta('platform', r[0]), content: r[0].content_visible ? toContent(r[0], r[0].promotion) : null };
  }

  async archive(actor: string, versionId: string): Promise<Buffer | undefined> {
    const r = await this.run<{ data: Buffer }>('select data from platform_market_chunks($1, $2)', [actor, versionId]);
    return r.length === 0 ? undefined : join(r);
  }

  async decisionCreate(actor: string, d: { id: string; kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; detailSha256: string; reason: string; compensatingControl: string | null; severity: string | null; expiresAt: Date | null }) {
    const r = await this.run<{ e: boolean }>('select platform_market_decision_create($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) as e',
      [actor, d.id, d.kind, d.name, d.version, d.integrity, JSON.stringify(d.detail), buf(d.detailSha256), d.reason, d.compensatingControl, d.severity, d.expiresAt]);
    return r[0]!.e;
  }

  private static decision(r: { kind: string; name: string; version: string; integrity: string; detail_sha256: Buffer }) {
    return { kind: r.kind, name: r.name, version: r.version, integrity: r.integrity, detailSha256: r.detail_sha256.toString('hex') };
  }

  async decisionConfirm(actor: string, id: string) {
    const r = await this.run<{ kind: string; name: string; version: string; integrity: string; detail_sha256: Buffer }>('select * from platform_market_decision_confirm($1, $2)', [actor, id]);
    return PgPlatformMarketRepository.decision(r[0]!);
  }

  async decisionRevoke(actor: string, id: string) {
    const r = await this.run<{ kind: string; name: string; version: string; integrity: string; detail_sha256: Buffer }>('select * from platform_market_decision_revoke($1, $2)', [actor, id]);
    return PgPlatformMarketRepository.decision(r[0]!);
  }

  async requests(actor: string) {
    const r = await this.run<{ kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; detail_sha256: Buffer; first_at: Date; last_at: Date; count: number }>('select * from platform_market_requests($1)', [actor]);
    return r.map((x) => ({ kind: x.kind, name: x.name, version: x.version, integrity: x.integrity, detail: x.detail, detailSha256: x.detail_sha256.toString('hex'), firstAt: x.first_at, lastAt: x.last_at, count: x.count }));
  }

  async decisionsFor(actor: string, triples: readonly Triple[]) {
    const r = await this.run<{ id: string; kind: string; name: string; version: string; integrity: string; detail: unknown; reason: string; severity: string | null; expires_at: Date | null; decided_by: string; decided_at: Date; second_approver: string | null }>(
      'select * from platform_market_decisions_for($1, $2)', [actor, JSON.stringify(triples)]);
    return r.map((x) => ({ id: x.id, kind: x.kind, name: x.name, version: x.version, integrity: x.integrity, detail: x.detail, reason: x.reason, severity: x.severity, expiresAt: x.expires_at, decidedBy: x.decided_by, decidedAt: x.decided_at, secondApprover: x.second_approver }));
  }

  async registryImport(actor: string, registry: string, records: readonly Triple[]) {
    return (await this.run<{ n: number }>('select platform_market_registry_import($1, $2, $3) as n', [actor, registry, JSON.stringify(records)]))[0]!.n;
  }

  async vulndbImport(actor: string, id: string, digest: string, updatedAt: Date) {
    return (await this.run<{ id: string }>('select platform_market_vulndb_import($1, $2, $3, $4) as id', [actor, id, buf(digest), updatedAt]))[0]!.id;
  }

  /** Spec 045: every package decision with its decision-level status (definer function, at most 1 001 rows). */
  async decisionsList(actor: string) {
    const r = await this.run<{ id: string; kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; reason: string; compensating_control: string | null; severity: string | null;
      expires_at: Date | null; decided_by: string; decided_at: Date; second_approver: string | null; second_approved_at: Date | null; revoked_at: Date | null; status: string }>('select * from platform_market_decisions_list($1)', [actor]);
    return r.map((x) => ({ id: x.id, kind: x.kind, name: x.name, version: x.version, integrity: x.integrity, detail: x.detail, reason: x.reason, compensatingControl: x.compensating_control, severity: x.severity,
      expiresAt: x.expires_at, decidedBy: x.decided_by, decidedAt: x.decided_at, secondApprover: x.second_approver, secondApprovedAt: x.second_approved_at, revokedAt: x.revoked_at, status: x.status as PackageDecisionStatus }));
  }

  async revocationRequests(actor: string) {
    const r = await this.run<{ archive_sha256: Buffer; first_at: Date; last_at: Date; count: number; resolved_at: Date | null }>('select * from platform_market_revocation_requests($1)', [actor]);
    return r.map((x) => ({ sha256: x.archive_sha256.toString('hex'), firstAt: x.first_at, lastAt: x.last_at, count: x.count, resolvedAt: x.resolved_at }));
  }

  async revocationResolve(actor: string, sha256: string, action: 'revoke' | 'dismiss', versionId: string | null) {
    await this.run('select platform_market_revocation_resolve($1, $2, $3, $4)', [actor, buf(sha256), action, versionId]);
  }

  async fallbackAssignment(member: string, versionId: string) {
    const r = await this.run<{ tenant_id: string; version_id: string }>('select * from market_fallback_assignment($1, $2)', [member, versionId]);
    return r[0] === undefined ? undefined : { tenantId: r[0].tenant_id, versionId: r[0].version_id };
  }

  async fallbackAssignments(member: string): Promise<VersionMeta[]> {
    const r = await this.run<Record<string, unknown>>(`select version_id, entry_id, entry_title, package_name, version, state, null::text as reject_code, false as install_suspended, submitted_by,
      $1::uuid as reviewer_id, true as fallback_review, created_at, null::timestamptz as decided_at, archive_sha256, tenant_id from market_fallback_assignments($1)`, [member]);
    return r.map((x) => toMeta('tenant', x as unknown as MetaRow));
  }

  async decisionSuspend(decisionId: string) {
    const r = await this.run<{ tenant_id: string | null; version_id: string }>('select * from platform_decision_suspend($1)', [decisionId]);
    return r.map((x) => ({ tenantId: x.tenant_id, versionId: x.version_id }));
  }

  async decisionsLapse(): Promise<string[]> {
    return (await this.run<{ id: string }>('select id from platform_decisions_lapse() id', [])).map((x) => x.id);
  }

  // ── Spec 049: platform review trials (tenant = the caller's own tenant, app.tenant_id) ──

  /** Creation only (R155): `actor` is the session principal; 42501 (not a platform admin of this tenant) → forbidden. */
  async reviewTrialVersion(tenantId: string, actor: string, versionId: string): Promise<PlatformReviewTrialTarget> {
    const r = (await this.db.withTenant(tenantId, (tx) => q<{ admissible: boolean; allowed: boolean; root_name: string | null; archive_sha256: Buffer | null; kernel_versions: string[] | null; authoring_kernels: string[] | null; build_required: boolean | null; conflicts: string[] | null }>(
      tx, 'select * from platform_market_review_trial($1, $2)', [actor, versionId])))[0];
    if (r === undefined || !r.admissible || r.root_name === null || r.archive_sha256 === null) return { admissible: false, allowed: false, rootName: '', sha256: '', kernelVersions: [], authoringKernels: [], buildRequired: true, conflicts: [] };
    return { admissible: true, allowed: r.allowed, rootName: r.root_name, sha256: r.archive_sha256.toString('hex'), kernelVersions: r.kernel_versions ?? [], authoringKernels: r.authoring_kernels ?? [], buildRequired: r.build_required !== false, conflicts: r.conflicts ?? [] };
  }

  /** Composition only (security L1): no actor; any error or no row is "not admissible". */
  async reviewTrialRef(tenantId: string, instanceId: string, trialId: string): Promise<PlatformReviewTrialRef | undefined> {
    try {
      const r = (await this.db.withTenant(tenantId, (tx) => tx.query<{ platform_version_id: string; entry_id: string; root_name: string; version: string | null; archive_sha256: Buffer; packages: PlatformReviewTrialRef['packages'] | null; reference_rows: Record<string, unknown> | null; kernel_versions: string[] | null; executable_static: boolean | null; has_skills: boolean | null; skills: { name: string; description: string }[] | null; kind: string }>(
        'select * from platform_market_trial_ref($1, $2)', [instanceId, trialId]))).rows[0];
      if (r === undefined || r.packages === null) return undefined;
      return { platformVersionId: r.platform_version_id, entryId: r.entry_id, rootName: r.root_name, version: r.version, sha256: r.archive_sha256.toString('hex'), packages: r.packages, referenceRows: r.reference_rows ?? {}, kernelVersions: r.kernel_versions ?? [], executableStatic: r.executable_static, hasSkills: r.has_skills, skills: r.skills ?? [], kind: r.kind === 'data' ? 'data' : 'dsh' };
    } catch {
      return undefined;
    }
  }

  /** Reconciliation (system): ids and a reason only. */
  async reviewMounted(): Promise<{ tenantId: string; memberId: string; instanceId: string; platformVersionId: string; reason: 'consent' | 'role' | 'review' }[]> {
    const r = await this.run<{ tenant_id: string; member_id: string; instance_id: string; platform_version_id: string; reason: 'consent' | 'role' | 'review' }>('select * from platform_market_review_mounted()', []);
    return r.map((x) => ({ tenantId: x.tenant_id, memberId: x.member_id, instanceId: x.instance_id, platformVersionId: x.platform_version_id, reason: x.reason }));
  }
}

/** System calls of the intake worker. Tenant versions: tenant tables in a tenant transaction; platform versions: definer functions. */
export class PgIntakeRepository implements IntakeRepository {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async pending(staleSeconds: number): Promise<PendingIntake[]> {
    const r = (await this.db.platformQuery<{ source: MarketSource; tenant_id: string | null; version_id: string; intake_attempts: number }>('select * from platform_intake_pending($1)', [staleSeconds])).rows;
    return r.map((x) => ({ source: x.source, tenantId: x.tenant_id, versionId: x.version_id, attempts: x.intake_attempts }));
  }

  async claim(p: PendingIntake, staleSeconds: number): Promise<ClaimedVersion | undefined> {
    if (p.source === 'platform') {
      const [r] = await this.db.withPlatform((tx) => q<{ archive_sha256: Buffer; archive_bytes: number; entry_package_name: string; entry_id: string; entry_kind: 'dsh' | 'data'; intake_attempts: number; submitted_by: string; reviewer_id: string | null; submitter_tenant: string }>(tx, 'select * from platform_intake_claim($1, $2)', [p.versionId, staleSeconds]));
      return r === undefined ? undefined : { source: 'platform', tenantId: null, versionId: p.versionId, sha256: r.archive_sha256.toString('hex'), bytes: r.archive_bytes, entryId: r.entry_id, entryPackageName: r.entry_package_name, entryKind: r.entry_kind, attempts: r.intake_attempts, submittedBy: r.submitted_by, reviewerId: r.reviewer_id, auditTenant: r.submitter_tenant };
    }
    const t = p.tenantId!;
    const [r] = await this.db.withTenant(t, (tx) => q<{ archive_sha256: Buffer; archive_bytes: number; package_name: string; entry_id: string; entry_kind: 'dsh' | 'data'; intake_attempts: number; submitted_by: string; reviewer_id: string | null }>(tx,
      `update market_versions v set intake_started_at = now(), intake_attempts = least(v.intake_attempts + 1, 2) from market_entries e
       where v.id = $1 and e.tenant_id = v.tenant_id and e.id = v.entry_id and v.state = 'checking'
         and (v.intake_started_at is null or v.intake_started_at < now() - make_interval(secs => $2))
       returning v.archive_sha256, v.archive_bytes, e.package_name, e.id as entry_id, e.kind as entry_kind, v.intake_attempts, v.submitted_by, v.reviewer_id`, [p.versionId, staleSeconds]));
    return r === undefined ? undefined : { source: 'tenant', tenantId: t, versionId: p.versionId, sha256: r.archive_sha256.toString('hex'), bytes: r.archive_bytes, entryId: r.entry_id, entryPackageName: r.package_name, entryKind: r.entry_kind, attempts: r.intake_attempts, submittedBy: r.submitted_by, reviewerId: r.reviewer_id, auditTenant: t };
  }

  async requeue(source: MarketSource, tenantId: string | null, versionId: string): Promise<void> {
    if (source === 'platform') await this.db.withPlatform((tx) => q(tx, 'select platform_intake_requeue($1)', [versionId]));
    else await this.db.withTenant(tenantId!, (tx) => q(tx, `update market_versions set intake_started_at = null, intake_attempts = greatest(intake_attempts - 1, 0) where id = $1 and state = 'checking'`, [versionId]));
  }

  async archive(c: ClaimedVersion): Promise<Buffer> {
    if (c.source === 'platform') return join(await this.db.withPlatform((tx) => q<{ data: Buffer }>(tx, 'select data from platform_intake_chunks($1)', [buf(c.sha256)])));
    return join(await this.db.withTenant(c.tenantId!, (tx) => q<{ data: Buffer }>(tx, 'select data from market_archive_chunks where archive_sha256 = $1 order by seq', [buf(c.sha256)])));
  }

  async decisions(triples: readonly Triple[]): Promise<PackageDecision[]> {
    const r = (await this.db.platformQuery<{ id: string; kind: PackageDecision['kind']; name: string; version: string; integrity: string; detail: Record<string, unknown>; detail_sha256: Buffer; severity: string | null; expires_at: Date | null; second_approver: string | null }>('select * from platform_intake_decisions($1)', [JSON.stringify(triples)])).rows;
    return r.map((x) => ({ id: x.id, kind: x.kind, name: x.name, version: x.version, integrity: x.integrity, detail: x.detail, detailSha256: x.detail_sha256.toString('hex'), severity: x.severity, expiresAt: x.expires_at, secondApprover: x.second_approver }));
  }

  async registry(triples: readonly Triple[]): Promise<Triple[]> {
    return (await this.db.platformQuery<Triple>('select name, version, integrity from platform_intake_registry($1)', [JSON.stringify(triples)])).rows;
  }

  async vulndbLatest() {
    const r = (await this.db.platformQuery<{ id: string; updated_at_db: Date; digest: Buffer; imported_at: Date }>('select id, updated_at_db, digest, imported_at from platform_intake_vulndb_latest()', [])).rows[0];
    return r === undefined ? undefined : { id: r.id, updatedAt: r.updated_at_db, digest: r.digest.toString('hex'), importedAt: r.imported_at };
  }

  async lock(keys: readonly bigint[]): Promise<void> {
    await this.db.withPlatform(async (tx) => {
      for (const k of keys) await tx.query('select pg_advisory_xact_lock($1)', [k.toString()]);
    });
  }

  async conflicts(c: ClaimedVersion, packages: readonly Triple[]): Promise<string[]> {
    const candidate = JSON.stringify(packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity })));
    if (c.source === 'platform') return (await this.db.withPlatform((tx) => q<{ c: string[] }>(tx, 'select platform_intake_conflicts($1, $2) as c', [candidate, c.entryId])))[0]!.c;
    return (await this.db.withTenant(c.tenantId!, (tx) => q<{ c: string[] }>(tx, 'select market_conflicts($1, $2) as c', [candidate, c.entryId])))[0]!.c;
  }

  async versionTaken(c: ClaimedVersion, version: string): Promise<boolean> {
    // Platform versions: the unique index (and the platform comparison set excluding the entry) answers at finish.
    if (c.source === 'platform') return false;
    const r = await this.db.withTenant(c.tenantId!, (tx) => q(tx, `select 1 from market_versions where entry_id = $1 and version = $2 and id <> $3 and state not in ('rejected', 'returned')`, [c.entryId, version, c.versionId]));
    return r.length > 0;
  }

  async request(r: { kind: string; name: string; version: string; integrity: string; detail: Record<string, unknown>; detailSha256: string }): Promise<void> {
    await this.db.withPlatform((tx) => q(tx, 'select platform_intake_request($1, $2, $3, $4, $5, $6)', [r.kind, r.name, r.version, r.integrity, JSON.stringify(r.detail), buf(r.detailSha256)]));
  }

  async finish(c: ClaimedVersion, r: IntakeResult): Promise<boolean> {
    const result = {
      ...(r.version === undefined ? {} : { version: r.version }), ...(r.intake === undefined ? {} : { intake: r.intake }), ...(r.files === undefined ? {} : { files: r.files }), ...(r.packages === undefined ? {} : { packages: r.packages }),
      ...(r.sbomSha256 === undefined ? {} : { sbomSha256: r.sbomSha256 }), ...(r.vulndbImportId === undefined ? {} : { vulndbImportId: r.vulndbImportId }), ...(r.executable === undefined ? {} : { executable: r.executable }),
      ...(r.hasSkills === undefined ? {} : { hasSkills: r.hasSkills }), ...(r.skills === undefined ? {} : { skills: r.skills }), ...(r.contentKinds === undefined ? {} : { contentKinds: r.contentKinds }),
      ...(r.referenceRows === undefined ? {} : { referenceRows: r.referenceRows }), ...(r.mcpServers === undefined ? {} : { mcpServers: r.mcpServers }), ...(r.kernelVersions === undefined ? {} : { kernelVersions: r.kernelVersions }),
      ...(r.readme === undefined || r.readme === null ? {} : { readme: r.readme }), ...(r.icon === undefined || r.icon === null ? {} : { iconBase64: r.icon.base64, iconType: r.icon.type }),
      ...(r.skillBodies === undefined || Object.keys(r.skillBodies).length === 0 ? {} : { skillBodies: r.skillBodies }),
      ...(r.dataDeclaration === undefined ? {} : { dataDeclaration: r.dataDeclaration }), ...(r.dataAdmittedKernels === undefined ? {} : { dataAdmittedKernels: r.dataAdmittedKernels }),
    };
    if (c.source === 'platform') return (await this.db.withPlatform((tx) => q<{ ok: boolean }>(tx, 'select platform_intake_finish($1, $2, $3, $4) as ok', [c.versionId, r.state, r.rejectCode, JSON.stringify(result)])))[0]!.ok;
    const rows = await this.db.withTenant(c.tenantId!, (tx) => q(tx, `update market_versions set state = $2, reject_code = $3,
        version = coalesce($4::jsonb->>'version', version), intake = coalesce($4::jsonb->'intake', intake), files = coalesce($4::jsonb->'files', files), packages = coalesce($4::jsonb->'packages', packages),
        sbom_sha256 = coalesce(decode($4::jsonb->>'sbomSha256', 'hex'), sbom_sha256), vulndb_import_id = coalesce(($4::jsonb->>'vulndbImportId')::uuid, vulndb_import_id),
        executable_static = coalesce(($4::jsonb->>'executable')::boolean, executable_static), has_skills = coalesce(($4::jsonb->>'hasSkills')::boolean, has_skills), skills = coalesce($4::jsonb->'skills', skills),
        categories_detected = coalesce(array(select jsonb_array_elements_text($4::jsonb->'contentKinds')), categories_detected),
        reference_rows = coalesce($4::jsonb->'referenceRows', reference_rows), mcp_servers = coalesce($4::jsonb->'mcpServers', mcp_servers),
        kernel_versions = coalesce(array(select jsonb_array_elements_text($4::jsonb->'kernelVersions')), kernel_versions),
        readme = coalesce($4::jsonb->>'readme', readme), icon = coalesce(decode($4::jsonb->>'iconBase64', 'base64'), icon), icon_type = coalesce($4::jsonb->>'iconType', icon_type),
        skill_bodies = $4::jsonb->'skillBodies',
        data_declaration = coalesce($4::jsonb->'dataDeclaration', data_declaration),
        data_admitted_kernels = coalesce(case when $4::jsonb ? 'dataAdmittedKernels' then array(select jsonb_array_elements_text($4::jsonb->'dataAdmittedKernels')) end, data_admitted_kernels)
      where id = $1 and state = 'checking' returning id`, [c.versionId, r.state, r.rejectCode, JSON.stringify(result)]));
    return rows.length > 0;
  }
}

/** System calls of the revocation module (definer functions, no tenant context). */
export class PgRevocationRepository {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async instancesWithArchive(sha256: string, tenantId: string | null): Promise<{ tenantId: string; instanceId: string }[]> {
    const r = (await this.db.platformQuery<{ tenant_id: string; instance_id: string }>('select tenant_id, instance_id from instances_with_archive($1, $2)', [buf(sha256), tenantId])).rows;
    return r.map((x) => ({ tenantId: x.tenant_id, instanceId: x.instance_id }));
  }

  async pending(): Promise<{ sha256: string; tenantId: string | null; revokedAt: Date }[]> {
    const r = (await this.db.platformQuery<{ archive_sha256: Buffer; tenant_id: string | null; revoked_at: Date }>('select * from platform_revocation_pending()', [])).rows;
    return r.map((x) => ({ sha256: x.archive_sha256.toString('hex'), tenantId: x.tenant_id, revokedAt: x.revoked_at }));
  }

  async clear(sha256: string, tenantId: string | null): Promise<void> {
    await this.db.platformQuery('select platform_revocation_clear($1, $2)', [buf(sha256), tenantId]);
  }

  async rowsElsewhere(sha256: string): Promise<{ tenantId: string; versionId: string }[]> {
    const r = (await this.db.platformQuery<{ tenant_id: string; version_id: string }>('select * from platform_revocation_rows($1)', [buf(sha256)])).rows;
    return r.map((x) => ({ tenantId: x.tenant_id, versionId: x.version_id }));
  }
}

/** Preparation-time market checks of the pipeline (spec 041 AC13, AC16). */
export class PgMarketAdmission {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  /** Per triple: an effective build approval and an identical public registry record (throws → the pipeline refuses). */
  async buildAdmission(triples: readonly Triple[]): Promise<{ name: string; version: string; integrity: string; approved: boolean; publicRecord: boolean }[]> {
    const r = (await this.db.platformQuery<{ name: string; version: string; integrity: string; approved: boolean; public_record: boolean }>('select * from market_build_admission($1)', [JSON.stringify(triples)])).rows;
    return r.map((x) => ({ name: x.name, version: x.version, integrity: x.integrity, approved: x.approved, publicRecord: x.public_record }));
  }

  /** Before every start: each archive of the generation is still visible to the tenant and not revoked (fixtures only by the record's mark). */
  async generationAdmissible(tenantId: string, instanceId: string, generation: number): Promise<boolean> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<{ ok: boolean }>('select market_generation_admissible($1, $2) as ok', [instanceId, generation]))).rows[0]!.ok;
  }
}
