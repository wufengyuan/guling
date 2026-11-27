// Plugin market service (spec 041 design 3 / 6, ADR-0047): entries, submissions and platform imports, reviewer
// assignment (with the platform-admin fallback), approve / return bound to the archive hash, recheck, withdraw and
// security revoke, promotion, platform openings with conflict checks, package decisions, the member catalog and
// fallback review. Every write commits with its audit row in one tenant transaction (ADR-0016); text written by people
// (entry text, comments, reasons) is checked for sensitive data first. The actor of every platform function is the
// session principal (R122).
import { createHash, randomUUID } from 'node:crypto';
import { INTL, type CryptoSuite } from '@guling/crypto';
import { cryptoUnavailable, type TenantHmac } from '../envelope/ports.ts';
import { canonicalJson, directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { can, holdsTenantAdminRole, type Action, type Principal } from '../authz.ts';
import { compileFormats, scanRequest, type IdentifierFormat } from '../egress-guard.ts';
import { DomainError } from '../errors.ts';
import { sensitiveFindings } from '../workspace.ts';
import { lockOrder, PLATFORM_LOCK, tenantLock } from './conflicts.ts';
import { detailSha256 } from './intake-decision.ts';
import { packageUnavailable, rootPackageOf, type ExportedPackage } from '../authoring/package-export.ts';
import { IntakeHostError, type CatalogVersion, type EntryInput, type IntakeHost, type PackageDecisionListRow, type PlatformMarketRepository, type PlatformReviewTrialTarget, type TenantMarketRepository, type VersionContent, type VersionMeta } from './ports.ts';
import { RETRYABLE_REJECT_CODES, type MarketSource, type Triple } from './types.ts';

export const CHUNK_BYTES = 1024 * 1024;
export const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024;
const reviewTrialForbidden = () => new DomainError('forbidden', '只有被分配的审核人可以试用待审版本', { publicCode: 'review-trial-forbidden' });
const NPM = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const forbidden = () => new DomainError('forbidden', '无权执行该市场操作', { publicCode: 'market-forbidden' });
/** Spec 045 decision 14: a list without a cursor over its fixed cap is refused, never truncated. */
export const resultTooLarge = () => new DomainError('unavailable', '数量超过控制台可显示的上限，请联系运维', { publicCode: 'result-too-large' });
export const MARKET_LIST_CAP = 500;
export const PACKAGE_DECISIONS_CAP = 1000;
const capped = <T>(rows: readonly T[], cap: number): T[] => {
  if (rows.length > cap) throw resultTooLarge();
  return [...rows];
};

/** Spec 045: the opaque fallback reviewer of the tenant market's reviewer parameter. */
export const PLATFORM_FALLBACK = 'platform-fallback';
/** `ReviewerRef` → the repository's reviewer (`null` = the fallback branch of `market_assign_reviewer`). */
export function reviewerRef(raw: string): string | null {
  if (raw === PLATFORM_FALLBACK) return null;
  if (!UUID.test(raw)) throw reviewerInvalid();
  return raw;
}

/**
 * Spec 045 design 2.9 (security M1): the one mapping of a tenant version's metadata for every tenant response — a fallback
 * reviewer's identity only for that reviewer (the audit chain keeps it). Tenant metadata is only built here.
 */
export function toTenantVersionMeta<M extends VersionMeta>(meta: M, callerId: string): M {
  return meta.fallbackReview && meta.reviewerId !== callerId ? { ...meta, reviewerId: null } : meta;
}
const entryNotFound = () => new DomainError('not-found', '插件条目不存在', { publicCode: 'entry-not-found' });
const versionNotFound = () => new DomainError('not-found', '插件版本不存在', { publicCode: 'version-not-found' });
const stateConflict = () => new DomainError('conflict', '版本状态不允许该操作', { publicCode: 'state-conflict' });
const textSensitive = () => new DomainError('invalid', '文本含敏感数据，请删除后重试', { publicCode: 'text-sensitive' });
const fileNotFound = () => new DomainError('not-found', '文件不存在', { publicCode: 'file-not-found' });
/** Spec 021 review M1: domain separation of the market audit's comment / reason HMACs. */
export const AUDIT_COMMENT_MAC_DOMAIN = 'audit-comment:';
export const AUDIT_REASON_MAC_DOMAIN = 'audit-reason:';
const sha256Hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const bad = () => new DomainError('invalid', '条目信息无效', { publicCode: 'entry-invalid' });
const str = (v: unknown, min: number, max: number) => typeof v === 'string' && v.length >= min && v.length <= max;

/** Spec 041: the market operations a version's maintainer, submitter and reviewer see; `content` per REQ-PLG-002 第 4 条. */
export interface VersionView {
  meta: VersionMeta;
  content: (Omit<VersionContent, 'packages'> & { packages: Triple[]; inheritedDecisions: Record<string, unknown>[] }) | null;
}

export interface CatalogEntry {
  source: MarketSource;
  entryId: string;
  packageName: string;
  title: string;
  description: string;
  authorLabel: string | null;
  categories: string[];
  labels: string[];
  updatedAt: Date;
  latestVersion: string | null;
  /** Spec 042 2026-11-23: `data` = a data plugin (spec 044), labelled in the workbench. */
  kind: 'dsh' | 'data';
}

/** Called after a committed security revoke (spec 041 AC18; the revocation service locates and stops instances). */
export interface RevocationSink {
  revoked(sha256: string, tenantId: string | null): Promise<void>;
}

/**
 * Fallback review (AC12): a repository view bound to the one assigned version of the assignment row. Every other call —
 * another version id, another tenant, another archive, any listing or write — throws (unit test `market-repo.test.ts`).
 */
const refuse = (): never => {
  throw new DomainError('not-found', '插件版本不存在', { publicCode: 'version-not-found' });
};
export function fallbackScope(repo: TenantMarketRepository, a: { tenantId: string; versionId: string }): Pick<TenantMarketRepository, 'version' | 'archive' | 'decide' | 'otherTenantAdmins'> {
  let sha: string | undefined;
  return {
    version: async (tenantId, versionId) => {
      if (tenantId !== a.tenantId || versionId !== a.versionId) return refuse();
      const v = await repo.version(tenantId, versionId);
      sha = v?.sha256;
      return v;
    },
    archive: async (tenantId, sha256) => (tenantId === a.tenantId && sha !== undefined && sha256 === sha ? repo.archive(tenantId, sha256) : refuse()),
    decide: async (tenantId, versionId, actor, decision, comment) => (tenantId === a.tenantId && versionId === a.versionId ? repo.decide(tenantId, versionId, actor, decision, comment) : refuse()),
    otherTenantAdmins: async (tenantId, memberId) => (tenantId === a.tenantId ? repo.otherTenantAdmins(tenantId, memberId) : refuse()),
  };
}

const NOTE: Record<string, string> = { 'dsh-client': '插件界面在右侧"开始"页打开（沙箱中运行）', 'dsh-commands': '斜杠命令不可用' };
/** Compatibility notes of a version's hints (REQ-PLG-001 第 3、5 条), shared with the workbench's `me/plugins` (spec 042). */
export const notesOf = (hints: readonly string[]): string[] => hints.filter((h) => NOTE[h] !== undefined).map((h) => NOTE[h]!);

export class MarketService {
  private readonly tenantRepo: TenantMarketRepository;
  private readonly platform: PlatformMarketRepository;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly formats: IdentifierFormat[];
  private readonly rootContentExemption: boolean;
  private readonly host: IntakeHost | undefined;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly maxBytes: number;
  private readonly onRevoked: RevocationSink | undefined;
  private readonly uploads = new Map<string, number>();
  private uploadsTotal = 0;
  private readonly clock: { now(): Date };
  private readonly pickHost: (() => string | undefined) | undefined;
  private readonly suite: CryptoSuite;
  private readonly hmac: TenantHmac;

  constructor(deps: {
    tenant: TenantMarketRepository;
    platform: PlatformMarketRepository;
    audit: AuditSink;
    tx?: Transactor;
    /** IDENTIFIER_FORMATS (raw list; registered formats are never exemptable). */
    formats?: unknown;
    /** NFR-SEC-010 revision, development switch only: `sensitive-root` becomes recheckable. */
    rootContentExemption?: boolean;
    intakeHost?: IntakeHost;
    archiveMaxBytes?: number;
    revocation?: RevocationSink;
    log?: (e: Record<string, unknown>) => void;
    clock?: { now(): Date };
    /** The intake worker's host choice (not draining, not failed after a recycle); absent: the first host. */
    pickHost?: () => string | undefined;
    /** The deployment suite (spec 021 table A A21: decision-detail digests); default intl. */
    suite?: CryptoSuite;
    /**
     * Spec 021 review M1 (table A A28): the tenant HMAC of review comments and withdrawal reasons in the audit
     * (`commentMac` / `reasonMac`). Unavailable → the decision or withdrawal is refused; never a keyless SHA-256.
     */
    hmac: TenantHmac;
  }) {
    this.suite = deps.suite ?? INTL;
    this.hmac = deps.hmac;
    this.pickHost = deps.pickHost;
    this.tenantRepo = deps.tenant;
    this.rootContentExemption = deps.rootContentExemption === true;
    this.platform = deps.platform;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.formats = compileFormats(deps.formats ?? []);
    this.host = deps.intakeHost;
    this.maxBytes = Math.min(deps.archiveMaxBytes ?? ARCHIVE_MAX_BYTES, ARCHIVE_MAX_BYTES);
    this.onRevoked = deps.revocation;
    this.log = deps.log ?? (() => undefined);
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  get archiveMaxBytes(): number {
    return this.maxBytes;
  }

  // ── helpers ────────────────────────────────────────────────────

  /** Sensitive data in a text written by a person: built-in rules and the deployment's registered formats. */
  sensitive(text: string): boolean {
    return sensitiveFindings(text).length > 0 || scanRequest(text, this.formats).length > 0;
  }

  /** The tenant market: `market.tenant.manage` (tenant admin role; spec 048 security review L4). */
  private requireTenantAdmin(p: Principal): void {
    if (!can(p, 'market.tenant.manage')) throw forbidden();
  }

  /** Spec 048 (D5): platform market entry points go through `authz.can`; the public error stays `market-forbidden`. */
  private requirePlatform(p: Principal, action: Extract<Action, `platform.market.${string}`>): void {
    if (!can(p, action)) throw forbidden();
  }

  private entryText(e: EntryInput): void {
    for (const t of [e.title, e.description, e.authorLabel ?? '', ...e.categories, ...e.labels]) if (this.sensitive(t)) throw textSensitive();
  }

  /** Validates an entry JSON (platform import query parameter, same rules as MarketEntryInput). */
  parseEntry(raw: unknown): EntryInput {
    const o = raw as Record<string, unknown>;
    if (o === null || typeof o !== 'object' || Array.isArray(o)) throw bad();
    for (const k of Object.keys(o)) if (!['packageName', 'kind', 'title', 'description', 'categories', 'labels', 'authorLabel'].includes(k)) throw bad();
    const list = (v: unknown, max: number) => v === undefined || (Array.isArray(v) && v.length <= max && v.every((x) => str(x, 1, 40)) && new Set(v).size === v.length);
    if (!str(o.packageName, 1, 214) || !NPM.test(o.packageName as string) || !str(o.title, 1, 60) || !str(o.description ?? '', 0, 300) || !list(o.categories, 8) || !list(o.labels, 16)) throw bad();
    if (o.authorLabel !== undefined && !str(o.authorLabel, 1, 80)) throw bad();
    // Spec 044: `data` entries (data plugins) for tenant admin uploads and platform imports; the kind never changes later.
    if (o.kind !== undefined && o.kind !== 'dsh' && o.kind !== 'data') throw bad();
    return { packageName: o.packageName as string, title: o.title as string, description: (o.description as string | undefined) ?? '', categories: (o.categories as string[] | undefined) ?? [], labels: (o.labels as string[] | undefined) ?? [], kind: (o.kind as 'dsh' | 'data' | undefined) ?? 'dsh', ...(o.authorLabel === undefined ? {} : { authorLabel: o.authorLabel as string }) };
  }

  private chunks(bytes: Buffer): Buffer[] {
    if (bytes.length === 0) throw new DomainError('invalid', '归档为空', { publicCode: 'archive-invalid' });
    if (bytes.length > this.maxBytes) throw new DomainError('too-large', '插件归档超过大小上限', { publicCode: 'archive-too-large' });
    const out: Buffer[] = [];
    for (let i = 0; i < bytes.length; i += CHUNK_BYTES) out.push(bytes.subarray(i, i + CHUNK_BYTES));
    return out;
  }

  /**
   * Per-tenant concurrent uploads ≤ 2 (design 6) and ≤ 4 in total (security review L2: bounded memory whatever the number
   * of tenants). The role is checked first (`market.tenant.manage` / platform admin), so no body is read for anyone else.
   */
  async withUploadSlot<T>(p: Principal, kind: 'tenant' | 'platform', fn: () => Promise<T>): Promise<T> {
    if (kind === 'tenant') this.requireTenantAdmin(p);
    else this.requirePlatform(p, 'platform.market.import');
    const tenantId = p.tenantId;
    const n = this.uploads.get(tenantId) ?? 0;
    if (n >= 2 || this.uploadsTotal >= 4) throw new DomainError('rate-limited', '同时进行的上传过多，请稍后重试', { publicCode: 'upload-busy' });
    this.uploads.set(tenantId, n + 1);
    this.uploadsTotal += 1;
    try {
      return await fn();
    } finally {
      this.uploadsTotal -= 1;
      const m = (this.uploads.get(tenantId) ?? 1) - 1;
      if (m <= 0) this.uploads.delete(tenantId);
      else this.uploads.set(tenantId, m);
    }
  }

  private async view(p: Principal, meta: VersionMeta, content: VersionContent | null, promotion?: Record<string, unknown> | null): Promise<VersionView> {
    if (content === null) return { meta, content: null };
    const triples = content.packages.map((x) => ({ name: x.name, version: x.version, integrity: x.integrity }));
    const inherited = triples.length === 0 ? [] : await this.platform.decisionsFor(p.memberId, triples);
    const { packages: _p, ...rest } = content;
    // Spec 045: the package triples in report order (findings and hints refer to them by index); no offsets or file names.
    return { meta, content: { ...rest, packages: triples, inheritedDecisions: inherited, ...(promotion === undefined ? {} : { promotion }) } };
  }

  /** Whether the caller may see a version's content (REQ-PLG-002 第 4 条): submitter, assigned reviewer, or once published. */
  private static contentVisible(p: Principal, m: VersionMeta): boolean {
    return m.submittedBy === p.memberId || m.reviewerId === p.memberId || ['published', 'withdrawn', 'revoked'].includes(m.state);
  }

  // ── tenant market ──────────────────────────────────────────────

  async createTenantEntry(p: Principal, e: EntryInput): Promise<{ entryId: string }> {
    this.requireTenantAdmin(p);
    const entry = this.parseEntry({ ...e, authorLabel: undefined, kind: e.kind ?? 'dsh' });
    this.entryText(entry);
    const id = randomUUID();
    await this.tx.inTenant(p.tenantId, async () => {
      await this.tenantRepo.createEntry(p.tenantId, id, p.memberId, entry);
      await this.audit.record({ type: 'market.entry-created', tenantId: p.tenantId, actor: p.memberId, target: id, after: { source: 'tenant', entryId: id, packageName: entry.packageName } });
    });
    return { entryId: id };
  }

  /** `reviewerId`: a non-submitter tenant admin, or `null` for the opaque platform fallback (spec 045 decision 7). */
  async submitTenantVersion(p: Principal, entryId: string, reviewerId: string | null, bytes: Buffer): Promise<{ status: 200 | 201; meta: VersionMeta }> {
    this.requireTenantAdmin(p);
    const chunks = this.chunks(bytes);
    const sha = sha256Hex(bytes);
    if (reviewerId !== null && reviewerId === p.memberId) throw reviewerInvalid();
    return this.tx.inTenant(p.tenantId, async () => {
      const entry = await this.tenantRepo.entry(p.tenantId, entryId);
      if (entry === undefined || entry.status !== 'active') throw entryNotFound();
      const existing = await this.tenantRepo.versionBySha(p.tenantId, sha);
      if (existing !== undefined) {
        if (existing.state === 'returned') throw new DomainError('conflict', '该归档已被退回，请修改后重新提交', { publicCode: 'state-conflict' });
        return { status: 200 as const, meta: toTenantVersionMeta(existing, p.memberId) };
      }
      const id = randomUUID();
      await this.tenantRepo.insertVersion(p.tenantId, { id, entryId, sha256: sha, bytes: bytes.length, submittedBy: p.memberId }, chunks);
      const fallback = await this.assign(p, id, reviewerId);
      // The actually assigned reviewer, read back in the same transaction, goes to the audit chain (spec 045 design 2.8).
      const meta = (await this.tenantRepo.versionBySha(p.tenantId, sha))!;
      await this.audit.record({ type: 'market.version-submitted', tenantId: p.tenantId, actor: p.memberId, target: id, after: { source: 'tenant', versionId: id, sha256: sha, bytes: bytes.length, reviewerId: meta.reviewerId, fallback } });
      return { status: 201 as const, meta: toTenantVersionMeta(meta, p.memberId) };
    });
  }

  // ── Spec 043 AC10: authored submissions (author, not necessarily a tenant admin) ──

  /** The opaque fallback candidate: the platform admin chosen by the database is never named to the member. */
  static readonly FALLBACK = { candidateId: 'platform-fallback', displayName: '平台审核（兜底）', fallback: true } as const;

  /** Active tenant admins other than the caller; none → only the opaque platform fallback. */
  async reviewerCandidates(p: Principal): Promise<{ candidateId: string; displayName: string; fallback: boolean }[]> {
    const list = await this.tx.inTenant(p.tenantId, () => this.tenantRepo.reviewerCandidates?.(p.tenantId, p.memberId) ?? Promise.resolve([]));
    return list.length === 0 ? [{ ...MarketService.FALLBACK }] : list.map((c) => ({ candidateId: c.id, displayName: c.displayName, fallback: false }));
  }

  /** Whether `reviewer` is one of `reviewerCandidates(p)` (the opaque fallback included). */
  async reviewerOffered(p: Principal, reviewer: string): Promise<boolean> {
    return (await this.reviewerCandidates(p)).some((c) => c.candidateId === reviewer);
  }

  /**
   * A ready draft as a new version of the author's own entry (spec 043 AC10), inside the author's member transaction
   * (`memberTx`): the entry is created with the author when the root name has none, reused only when the author created
   * it (409 `entry-owned-by-other` otherwise); entry text checked; the draft's chunks re-joined and compared with the
   * draft's hash and size; the version `origin = authoring`, then the reviewer — a non-author tenant admin, or the opaque
   * fallback when there is none (the database refuses the fallback otherwise). Open submissions per member are capped.
   */
  /** Spec 043 AC10: the caller's non-terminal authored submissions. */
  async openAuthoredSubmissions(p: Principal): Promise<number> {
    if (this.tenantRepo.openAuthoredCount === undefined) throw new DomainError('unavailable', '市场暂不可用', { publicCode: 'market-unavailable' });
    return this.tenantRepo.openAuthoredCount(p.tenantId, p.memberId);
  }

  async submitAuthoredVersion(p: Principal, memberTx: <T>(fn: () => Promise<T>) => Promise<T>, d: { draftId: string; sha256: string; bytes: Buffer; rootName: string; stored?: () => Promise<StoredDraftArchive | undefined> }, entryIn: { title: string; description: string; categories: string[]; labels: string[] }, reviewer: string, openMax: number): Promise<{ versionId: string; entryId: string; fallback: boolean }> {
    const repo = this.tenantRepo;
    if (repo.entryByPackage === undefined || repo.createAuthoredEntry === undefined || repo.insertAuthoredVersion === undefined || repo.assignReviewerAsAuthor === undefined || repo.openAuthoredCount === undefined) throw new DomainError('unavailable', '市场暂不可用', { publicCode: 'market-unavailable' });
    if (sha256Hex(d.bytes) !== d.sha256) {
      this.log({ level: 'alert', event: 'authoring.draft-bytes-mismatch', tenantId: p.tenantId, draftId: d.draftId });
      throw new DomainError('integrity', '草稿内容校验失败');
    }
    if (reviewer === p.memberId) throw reviewerInvalid();
    // Security review M1: only a value the caller was offered (a non-author tenant admin, or the opaque fallback).
    if (!(await this.reviewerOffered(p, reviewer))) throw reviewerInvalid();
    const entry = this.parseEntry({ packageName: d.rootName, title: entryIn.title, description: entryIn.description, categories: entryIn.categories, labels: entryIn.labels, kind: 'dsh', authorLabel: undefined });
    this.entryText(entry);
    let chunks = this.chunks(d.bytes);
    return memberTx(async () => {
      // Design 2.4 / security review L1: inside the member transaction, the draft's chunks are re-joined and compared with
      // the draft row (chunk count, SHA-256, bytes); the re-joined bytes are what the version gets. Mismatch: alert, refuse.
      if (d.stored !== undefined) {
        const st = await d.stored();
        const joined = st === undefined ? undefined : Buffer.concat(st.chunks);
        const expectedChunks = st?.bytes == null ? -1 : Math.ceil(st.bytes / AUTHORED_CHUNK_BYTES);
        if (st === undefined || joined === undefined || st.sha256 !== d.sha256 || st.bytes !== d.bytes.length || st.chunks.length !== expectedChunks || joined.length !== st.bytes || sha256Hex(joined) !== st.sha256) {
          this.log({ level: 'alert', event: 'authoring.draft-chunks-mismatch', tenantId: p.tenantId, draftId: d.draftId });
          throw new DomainError('integrity', '草稿内容校验失败');
        }
        chunks = this.chunks(joined);
      }
      if ((await repo.openAuthoredCount!(p.tenantId, p.memberId)) >= openMax) throw new DomainError('rate-limited', '未决的提交过多，请等待审核后再提交', { publicCode: 'submission-quota' });
      const existingVersion = await repo.versionBySha(p.tenantId, d.sha256);
      if (existingVersion !== undefined) throw new DomainError('conflict', '该版本已提交过', { publicCode: 'version-exists' });
      let found = await repo.entryByPackage!(p.tenantId, d.rootName);
      let entryId: string;
      if (found === undefined) {
        entryId = randomUUID();
        await repo.createAuthoredEntry!(p.tenantId, entryId, p.memberId, entry);
        await this.audit.record({ type: 'market.entry-created', tenantId: p.tenantId, actor: p.memberId, target: entryId, after: { source: 'tenant', entryId, packageName: entry.packageName, authorMemberId: p.memberId } });
        found = { id: entryId, authorMemberId: p.memberId, status: 'active' };
      } else {
        if (found.authorMemberId !== p.memberId) throw new DomainError('conflict', '该插件条目不是你创作的，不能提交新版本', { publicCode: 'entry-owned-by-other' });
        if (found.status !== 'active') throw entryNotFound();
        entryId = found.id;
      }
      const versionId = randomUUID();
      await repo.insertAuthoredVersion!(p.tenantId, { id: versionId, entryId, sha256: d.sha256, bytes: d.bytes.length, submittedBy: p.memberId, draftId: d.draftId }, chunks);
      let fallback: boolean;
      try {
        fallback = await repo.assignReviewerAsAuthor!(p.tenantId, p.memberId, versionId, reviewer === MarketService.FALLBACK.candidateId ? null : reviewer);
      } catch (error) {
        if (String((error as Error).message).includes('reviewer-invalid') || String((error as Error).message).includes('market-forbidden')) throw reviewerInvalid();
        throw error;
      }
      // Spec 045 design 2.8: the actually assigned reviewer (read back in the same transaction) goes to the audit chain only.
      const assigned = (await repo.versionBySha(p.tenantId, d.sha256))?.reviewerId ?? null;
      await this.audit.record({ type: 'market.version-submitted', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { source: 'tenant', origin: 'authoring', versionId, draftId: d.draftId, sha256: d.sha256, bytes: d.bytes.length, fallback, reviewerId: assigned } });
      await this.audit.record({ type: 'market.reviewer-changed', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, by: 'author', fallback, to: assigned } });
      return { versionId, entryId, fallback };
    });
  }

  /** The caller's own authored versions; a fallback reviewer is shown only as "平台审核（兜底）" (never their identity). */
  async authorVersions(p: Principal): Promise<(VersionMeta & { reviewerName: string | null })[]> {
    const list = await this.tx.inTenant(p.tenantId, () => this.tenantRepo.authoredVersions?.(p.tenantId, p.memberId) ?? Promise.resolve([]));
    return list.map((v) => ({ ...v, reviewerId: v.fallbackReview ? null : v.reviewerId, reviewerName: v.fallbackReview ? MarketService.FALLBACK.displayName : null }));
  }

  async authorVersion(p: Principal, versionId: string): Promise<{ meta: VersionMeta & { reviewerName: string | null }; content: VersionContent | null; decisionComment: string | null }> {
    return this.tx.inTenant(p.tenantId, async () => {
      const v = await this.tenantRepo.version(p.tenantId, versionId);
      const own = (await this.tenantRepo.authoredVersions?.(p.tenantId, p.memberId) ?? []).some((x) => x.versionId === versionId);
      if (v === undefined || !own || v.submittedBy !== p.memberId) throw versionNotFound();
      const { content, promotedVersionId: _x, ...meta } = v;
      return { meta: { ...meta, reviewerId: meta.fallbackReview ? null : meta.reviewerId, reviewerName: meta.fallbackReview ? MarketService.FALLBACK.displayName : null }, content, decisionComment: ((v as unknown as { decisionComment?: string | null }).decisionComment ?? null) };
    });
  }

  /**
   * "导出插件包" of the caller's own authored version (grant, same visibility as `authorVersion`): the root package sliced
   * from the market archive at intake's offsets, checked against the version hash and the package integrity.
   */
  async authorVersionPackage(p: Principal, versionId: string): Promise<ExportedPackage> {
    const { meta, content } = await this.authorVersion(p, versionId);
    // Never a rejected or (security) revoked version, nor one whose intake has not finished.
    if (!['needs-decision', 'pending-review', 'returned', 'published', 'withdrawn'].includes(meta.state) || content === null || meta.version === null || content.packages.length === 0) throw packageUnavailable();
    const archive = await this.tx.inTenant(p.tenantId, () => this.tenantRepo.archive(p.tenantId, meta.sha256));
    const pkg = rootPackageOf(archive, meta.sha256, content.packages, meta.packageName, meta.version);
    try {
      await this.tx.inTenant(p.tenantId, async () => {
        await this.audit.record({ type: 'authoring.package-exported', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { source: 'version', versionId, sha256: meta.sha256, integrity: pkg.integrity, bytes: pkg.bytes.length } });
      });
    } catch (error) {
      throw new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable', cause: error });
    }
    return pkg;
  }

  async listTenantVersions(p: Principal, state?: string): Promise<VersionMeta[]> {
    this.requireTenantAdmin(p);
    const rows = await this.tx.inTenant(p.tenantId, () => this.tenantRepo.versions(p.tenantId, state));
    return capped(rows, MARKET_LIST_CAP).map((m) => toTenantVersionMeta(m, p.memberId));
  }

  /** `market_assign_reviewer` with the database's refusals as `reviewer-invalid` (a submitter id is refused before). */
  private async assign(p: Principal, versionId: string, reviewerId: string | null): Promise<boolean> {
    try {
      return await this.tenantRepo.assignReviewer(p.tenantId, p.memberId, versionId, reviewerId);
    } catch (error) {
      if (error instanceof DomainError && error.publicCode === 'reviewer-invalid') throw error;
      if (String((error as Error).message).includes('reviewer-invalid')) throw reviewerInvalid();
      throw error;
    }
  }

  private async tenantVersion(tenantId: string, versionId: string) {
    const v = await this.tenantRepo.version(tenantId, versionId);
    if (v === undefined) throw versionNotFound();
    return v;
  }

  async getTenantVersion(p: Principal, versionId: string): Promise<VersionView> {
    this.requireTenantAdmin(p);
    return this.tx.inTenant(p.tenantId, async () => {
      const v = await this.tenantVersion(p.tenantId, versionId);
      const { content, promotedVersionId: _x, ...meta } = v;
      return this.view(p, toTenantVersionMeta(meta, p.memberId), MarketService.contentVisible(p, meta) ? content : null);
    });
  }

  /** Reads one file of a version (submitter / reviewer only): exact match with the stored file list, re-checked content. */
  private async readFile(p: Principal, meta: VersionMeta, content: VersionContent | null, archive: () => Promise<Buffer | undefined>, q: { package: string; version: string; path: string }): Promise<{ sensitive: boolean; base64: string | null }> {
    if (content === null || (meta.submittedBy !== p.memberId && meta.reviewerId !== p.memberId)) throw versionNotFound();
    const item = content.files.find((f) => f.package === q.package && f.version === q.version && f.path === q.path);
    if (item === undefined || item.path.startsWith('<redacted-path-')) throw fileNotFound();
    const pkgIndex = content.packages.findIndex((x) => x.name === q.package && x.version === q.version);
    const findings = (content.intake.findings as { package: number; path: string }[] | undefined) ?? [];
    if (findings.some((f) => f.package === pkgIndex && f.path === q.path)) return { sensitive: true, base64: null };
    if (item.size > 1024 * 1024) throw new DomainError('too-large', '文件超过 1 MiB，无法在线查看', { publicCode: 'file-too-large' });
    if (this.host === undefined) throw intakeUnavailable();
    const bytes = await archive();
    if (bytes === undefined) throw versionNotFound();
    const hostId = this.pickHost !== undefined ? this.pickHost() : this.host.hosts()[0]?.hostId;
    if (hostId === undefined) throw intakeUnavailable();
    const host = { hostId };
    const job = `rf-${randomUUID()}`;
    let data: Buffer;
    try {
      data = await this.host.readFile(host.hostId, { job, archive: bytes, package: { name: q.package, version: q.version }, path: q.path });
    } catch (error) {
      if (error instanceof IntakeHostError && error.code === 'file-not-found') throw fileNotFound();
      throw intakeUnavailable(error);
    } finally {
      await this.host.done(host.hostId, job).catch(() => undefined);
    }
    if (sha256Hex(data) !== item.sha256) throw fileNotFound();
    if (this.sensitive(data.toString('latin1')) || this.sensitive(data.toString('utf8'))) return { sensitive: true, base64: null };
    return { sensitive: false, base64: data.toString('base64') };
  }

  async getTenantVersionFile(p: Principal, versionId: string, q: { package: string; version: string; path: string }) {
    this.requireTenantAdmin(p);
    const v = await this.tx.inTenant(p.tenantId, () => this.tenantVersion(p.tenantId, versionId));
    return this.readFile(p, v, v.content, () => this.tx.inTenant(p.tenantId, () => this.tenantRepo.archive(p.tenantId, v.sha256)), q);
  }

  /** `reviewerId`: a non-submitter tenant admin, or `null` for the opaque platform fallback (spec 045 decision 7). */
  async assignTenantReviewer(p: Principal, versionId: string, reviewerId: string | null): Promise<void> {
    this.requireTenantAdmin(p);
    await this.tx.inTenant(p.tenantId, async () => {
      const v = await this.tenantVersion(p.tenantId, versionId);
      const fallback = await this.assign(p, versionId, reviewerId);
      const after = await this.tenantVersion(p.tenantId, versionId);
      await this.audit.record({ type: 'market.reviewer-changed', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, from: v.reviewerId, to: after.reviewerId, fallback } });
    });
  }

  private checkDecision(meta: VersionMeta, d: { decision: 'approve' | 'return'; archiveSha256: string; comment?: string }): string | null {
    if (meta.state !== 'pending-review') throw stateConflict();
    if (meta.sha256 !== d.archiveSha256) throw new DomainError('conflict', '归档杂凑与版本不一致', { publicCode: 'archive-sha-mismatch' });
    if (d.decision === 'return') {
      if (d.comment === undefined || d.comment.trim() === '') throw new DomainError('invalid', '退回须填写意见', { publicCode: 'comment-required' });
      if (this.sensitive(d.comment)) throw new DomainError('invalid', '意见含敏感数据，请删除后重试', { publicCode: 'comment-sensitive' });
      return d.comment;
    }
    return null;
  }

  /** Spec 021 review M1: a tenant HMAC of free text for the audit (domain-separated); failure refuses (503). */
  private async textMac(tenantId: string, domain: typeof AUDIT_COMMENT_MAC_DOMAIN | typeof AUDIT_REASON_MAC_DOMAIN, text: string): Promise<{ mac: string; macVersion: number }> {
    try {
      const r = await this.hmac.hmac(tenantId, Buffer.from(`${domain}${text}`, 'utf8'));
      return { mac: r.mac.toString('hex'), macVersion: r.kekVersion };
    } catch (error) {
      throw cryptoUnavailable(error);
    }
  }

  private async commentMac(tenantId: string, comment: string | null): Promise<{ commentMac: string | null; macVersion: number | null }> {
    if (comment === null) return { commentMac: null, macVersion: null };
    const m = await this.textMac(tenantId, AUDIT_COMMENT_MAC_DOMAIN, comment);
    return { commentMac: m.mac, macVersion: m.macVersion };
  }

  private async reasonMac(tenantId: string, reason: string): Promise<{ reasonMac: string; macVersion: number }> {
    const m = await this.textMac(tenantId, AUDIT_REASON_MAC_DOMAIN, reason);
    return { reasonMac: m.mac, macVersion: m.macVersion };
  }

  async decideTenantVersion(p: Principal, versionId: string, d: { decision: 'approve' | 'return'; archiveSha256: string; comment?: string }): Promise<void> {
    this.requireTenantAdmin(p);
    await this.tx.inTenant(p.tenantId, async () => {
      const v = await this.tenantVersion(p.tenantId, versionId);
      if (v.reviewerId !== p.memberId || v.fallbackReview || v.submittedBy === p.memberId) throw versionNotFound();
      const comment = this.checkDecision(v, d);
      const mac = await this.commentMac(p.tenantId, comment);
      await this.tenantRepo.decide(p.tenantId, versionId, p.memberId, d.decision, comment);
      await this.audit.record({ type: 'market.version-decided', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, sha256: v.sha256, decision: d.decision, ...mac, fallback: false } });
    });
  }

  private recheckable(m: VersionMeta): boolean {
    if (m.state === 'rejected' && m.rejectCode === 'sensitive-root') return this.rootContentExemption;
    return m.state === 'needs-decision' || (m.state === 'rejected' && m.rejectCode !== null && RETRYABLE_REJECT_CODES.includes(m.rejectCode));
  }

  async recheckTenantVersion(p: Principal, versionId: string): Promise<void> {
    this.requireTenantAdmin(p);
    await this.tx.inTenant(p.tenantId, async () => {
      const v = await this.tenantVersion(p.tenantId, versionId);
      if (!this.recheckable(v)) throw stateConflict();
      const r = await this.tenantRepo.recheck(p.tenantId, versionId);
      await this.audit.record({ type: 'market.version-rechecked', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, fromState: r.fromState, rejectCode: r.rejectCode } });
    });
  }

  async withdrawTenantVersion(p: Principal, versionId: string, w: { reason: string; security: boolean }): Promise<void> {
    this.requireTenantAdmin(p);
    if (this.sensitive(w.reason)) throw textSensitive();
    const reason = await this.reasonMac(p.tenantId, w.reason);
    const sha = await this.tx.inTenant(p.tenantId, async () => {
      const v = await this.tenantVersion(p.tenantId, versionId);
      if (w.security ? !['published', 'withdrawn'].includes(v.state) : v.state !== 'published') throw stateConflict();
      const r = await this.tenantRepo.withdraw(p.tenantId, versionId, p.memberId, w.reason, w.security);
      await this.audit.record({ type: 'market.version-withdrawn', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, sha256: r.sha256, security: w.security, ...reason } });
      if (w.security) await this.audit.record({ type: 'market.revocation-escalated', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, sha256: r.sha256 } });
      return r.sha256;
    });
    if (w.security) {
      this.log({ level: 'alert', event: 'market.revocation-escalation', tenantId: p.tenantId, versionId });
      await this.onRevoked?.revoked(sha, p.tenantId).catch((error: unknown) => this.log({ level: 'alert', event: 'market.revocation-apply-failed', error: String(error) }));
    }
  }

  async promoteTenantVersion(p: Principal, versionId: string, o: { consent: boolean; attribution?: 'neutral' | 'tenant' }): Promise<{ platformVersionId: string }> {
    this.requireTenantAdmin(p);
    if (o.consent !== true) throw new DomainError('invalid', '须签署同意', { publicCode: 'confirm-required' });
    const attribution = o.attribution ?? 'neutral';
    return this.tx.inTenant(p.tenantId, async () => {
      const v = await this.tenantVersion(p.tenantId, versionId);
      if (v.state !== 'published') throw stateConflict();
      const r = await this.tenantRepo.promote(p.tenantId, p.memberId, versionId, attribution, randomUUID());
      await this.audit.record({ type: 'market.promotion-consented', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { tenantVersionId: versionId, sha256: v.sha256, attribution, platformVersionId: r.platformVersionId } });
      return { platformVersionId: r.platformVersionId };
    });
  }

  // ── platform openings (tenant admin) ───────────────────────────

  async listPlatformEntriesForTenant(p: Principal) {
    this.requireTenantAdmin(p);
    return this.tx.inTenant(p.tenantId, async () => {
      const rows = await this.tenantRepo.platformOffer(p.tenantId, p.memberId);
      return {
        openAll: await this.tenantRepo.openAllId(p.tenantId),
        entries: rows.map((r) => ({ entry: { source: 'platform' as const, entryId: r.entryId, packageName: r.packageName, title: r.title, description: r.description, authorLabel: r.authorLabel, categories: r.categories, labels: r.labels, updatedAt: r.updatedAt, latestVersion: r.latestVersion }, openingId: r.openingId, blockedVersions: r.blocked })),
      };
    });
  }

  async openPlatformEntry(p: Principal, o: { entryId?: string; all?: boolean; confirm?: boolean }): Promise<{ openingId: string; skipped: { entryId: string; conflicts: string[] }[] }> {
    this.requireTenantAdmin(p);
    if (o.all === true) {
      if (o.confirm !== true) throw new DomainError('invalid', '开放整个平台市场须二次确认', { publicCode: 'confirm-required' });
      return this.tx.inTenant(p.tenantId, async () => {
        await this.tenantRepo.lock(lockOrder([p.tenantId], true));
        const offer = await this.tenantRepo.platformOffer(p.tenantId, p.memberId);
        const skipped: { entryId: string; conflicts: string[] }[] = [];
        for (const e of offer) {
          const c = await this.tenantRepo.openingConflicts(p.tenantId, e.entryId);
          if (c.length > 0) skipped.push({ entryId: e.entryId, conflicts: c });
        }
        // Conflicting entries are not opened: the open-all row covers the rest; each skipped entry's versions get block rows.
        const id = randomUUID();
        await this.tenantRepo.open(p.tenantId, id, p.memberId, null);
        for (const s of skipped) await this.tenantRepo.blockEntry(p.tenantId, s.entryId, s.conflicts);
        await this.audit.record({ type: 'market.platform-open-all', tenantId: p.tenantId, actor: p.memberId, target: id, after: { skipped: skipped.map((s) => s.entryId) } });
        return { openingId: id, skipped };
      });
    }
    if (o.entryId === undefined || !UUID.test(o.entryId)) throw new DomainError('invalid', '请指定平台条目', { publicCode: 'entry-invalid' });
    const entryId = o.entryId;
    return this.tx.inTenant(p.tenantId, async () => {
      await this.tenantRepo.lock(lockOrder([p.tenantId], true));
      const conflicts = await this.tenantRepo.openingConflicts(p.tenantId, entryId);
      if (conflicts.length > 0) throw new DomainError('conflict', '该平台条目与本单位已有插件的包版本冲突', { publicCode: 'name-version-conflict', details: conflicts });
      const id = randomUUID();
      await this.tenantRepo.open(p.tenantId, id, p.memberId, entryId);
      await this.audit.record({ type: 'market.platform-opened', tenantId: p.tenantId, actor: p.memberId, target: id, after: { entryId } });
      return { openingId: id, skipped: [] };
    });
  }

  async closePlatformOpening(p: Principal, openingId: string): Promise<void> {
    this.requireTenantAdmin(p);
    await this.tx.inTenant(p.tenantId, async () => {
      const r = await this.tenantRepo.close(p.tenantId, openingId);
      if (r === undefined) throw new DomainError('not-found', '开放记录不存在', { publicCode: 'opening-not-found' });
      await this.audit.record({ type: 'market.platform-closed', tenantId: p.tenantId, actor: p.memberId, target: openingId, after: { entryId: r.entryId } });
    });
  }

  // ── member catalog ─────────────────────────────────────────────

  /** Published / withdrawn versions visible to the tenant's members (blocked platform versions hidden). */
  async catalog(tenantId: string): Promise<CatalogVersion[]> {
    return (await this.tx.inTenant(tenantId, () => this.tenantRepo.catalog(tenantId))).filter((v) => !v.blocked);
  }

  async listEntries(p: Principal, q: { q?: string; source?: MarketSource; category?: string; label?: string; sort?: 'updated' | 'title'; cursor?: string }): Promise<{ entries: CatalogEntry[]; nextCursor: string | null }> {
    const all = await this.catalog(p.tenantId);
    const byEntry = new Map<string, CatalogVersion[]>();
    for (const v of all) byEntry.set(`${v.source}:${v.entryId}`, [...(byEntry.get(`${v.source}:${v.entryId}`) ?? []), v]);
    let entries: CatalogEntry[] = [];
    for (const vs of byEntry.values()) {
      if (!vs.some((v) => v.state === 'published' || v.state === 'withdrawn')) continue;
      const first = vs[0]!;
      const published = vs.filter((v) => v.state === 'published').toSorted((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));
      entries.push({ source: first.source, entryId: first.entryId, packageName: first.packageName, title: first.title, description: first.description, authorLabel: first.authorLabel, categories: first.categories, labels: first.labels, updatedAt: new Date(Math.max(...vs.map((v) => v.publishedAt?.getTime() ?? 0))), latestVersion: published[0]?.version ?? null, kind: first.kind ?? 'dsh' });
    }
    const needle = q.q?.toLowerCase();
    entries = entries.filter((e) => (q.source === undefined || e.source === q.source) && (q.category === undefined || e.categories.includes(q.category)) && (q.label === undefined || e.labels.includes(q.label))
      && (needle === undefined || [e.title, e.description, e.packageName].some((t) => t.toLowerCase().includes(needle))));
    entries.sort(q.sort === 'title' ? (a, b) => a.title.localeCompare(b.title) || a.entryId.localeCompare(b.entryId) : (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || a.entryId.localeCompare(b.entryId));
    const start = q.cursor === undefined ? 0 : Number.parseInt(Buffer.from(q.cursor, 'base64url').toString(), 10) || 0;
    const page = entries.slice(start, start + 50);
    return { entries: page, nextCursor: start + 50 < entries.length ? Buffer.from(String(start + 50)).toString('base64url') : null };
  }

  async getEntry(p: Principal, source: MarketSource, entryId: string) {
    const vs = (await this.catalog(p.tenantId)).filter((v) => v.source === source && v.entryId === entryId);
    if (!vs.some((v) => v.state === 'published' || v.state === 'withdrawn')) throw entryNotFound();
    const sorted = vs.toSorted((a, b) => (b.publishedAt?.getTime() ?? 0) - (a.publishedAt?.getTime() ?? 0));
    const latest = sorted.find((v) => v.state === 'published') ?? sorted[0]!;
    return {
      source, entryId, packageName: latest.packageName, title: latest.title, description: latest.description, authorLabel: latest.authorLabel, categories: latest.categories, labels: latest.labels, kind: latest.kind ?? 'dsh',
      updatedAt: new Date(Math.max(...vs.map((v) => v.publishedAt?.getTime() ?? 0))), latestVersion: sorted.find((v) => v.state === 'published')?.version ?? null,
      readme: latest.readme, icon: latest.icon,
      versions: sorted.map((v) => ({
        versionId: v.versionId, version: v.version, state: v.state, sha256: v.sha256, kernelVersions: v.kernelVersions, publishedAt: v.publishedAt, reviewerId: v.reviewerId, decidedAt: v.decidedAt,
        installSuspended: v.installSuspended, executable: v.executable, contentKinds: v.contentKinds, hints: v.hints,
        // Security review (info): reviewer member ids only for administrators.
        // Spec 045: a fallback reviewer's identity is never shown in market responses.
        ...(holdsTenantAdminRole(p) ? {} : { reviewerId: null }), ...(v.fallbackReview === true && v.reviewerId !== p.memberId ? { reviewerId: null } : {}), notes: v.hints.filter((h) => NOTE[h] !== undefined).map((h) => NOTE[h]!), skills: v.skills,
      })),
    };
  }

  // ── platform market ────────────────────────────────────────────

  async importPlatformArchive(p: Principal, o: { expectSha256: string; entry: string; reviewerId: string }, bytes: Buffer): Promise<{ status: 200 | 201; meta: VersionMeta }> {
    this.requirePlatform(p, 'platform.market.import');
    const chunks = this.chunks(bytes);
    const sha = sha256Hex(bytes);
    if (sha !== o.expectSha256) throw new DomainError('conflict', '归档杂凑与期望值不一致', { publicCode: 'archive-sha-mismatch' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(o.entry);
    } catch {
      throw new DomainError('invalid', '条目信息无效', { publicCode: 'entry-invalid' });
    }
    const entry = this.parseEntry(parsed);
    this.entryText(entry);
    if (o.reviewerId === p.memberId) throw reviewerInvalid();
    const r = await this.tx.inTenant(p.tenantId, async () => {
      const e = await this.platform.ensureEntry(p.memberId, entry);
      if (e.created) await this.audit.record({ type: 'market.entry-created', tenantId: p.tenantId, actor: p.memberId, target: e.entryId, after: { source: 'platform', entryId: e.entryId, packageName: entry.packageName } });
      const v = await this.platform.importVersion(p.memberId, { entryId: e.entryId, versionId: randomUUID(), sha256: sha, bytes: bytes.length, reviewerId: o.reviewerId }, chunks);
      if (v.created) await this.audit.record({ type: 'market.version-submitted', tenantId: p.tenantId, actor: p.memberId, target: v.versionId, after: { source: 'platform', versionId: v.versionId, sha256: sha, bytes: bytes.length, reviewerId: o.reviewerId } });
      return v;
    });
    const meta = (await this.platform.version(p.memberId, r.versionId))!;
    const { content: _c, ...m } = meta;
    return { status: r.created ? 201 : 200, meta: m };
  }

  async importRegistryRecords(p: Principal, o: { registry: string; records: Triple[] }): Promise<{ imported: number }> {
    this.requirePlatform(p, 'platform.market.import');
    return this.tx.inTenant(p.tenantId, async () => {
      const n = await this.platform.registryImport(p.memberId, o.registry, o.records);
      await this.audit.record({ type: 'market.registry-records-imported', tenantId: p.tenantId, actor: p.memberId, target: o.registry, after: { count: n, submitted: o.records.length } });
      return { imported: n };
    });
  }

  async registerVulndbImport(p: Principal, o: { digest: string; updatedAt: Date }): Promise<{ id: string }> {
    this.requirePlatform(p, 'platform.market.import');
    // Security review L1: a database claiming to be newer than now cannot have been imported now.
    if (Number.isNaN(o.updatedAt.getTime()) || o.updatedAt.getTime() > this.clock.now().getTime() + 60_000) throw new DomainError('invalid', '漏洞库的更新时间无效', { publicCode: 'vulndb-invalid' });
    return this.tx.inTenant(p.tenantId, async () => {
      const id = await this.platform.vulndbImport(p.memberId, randomUUID(), o.digest, o.updatedAt);
      await this.audit.record({ type: 'market.vulndb-imported', tenantId: p.tenantId, actor: p.memberId, target: id, after: { digest: o.digest, updatedAt: o.updatedAt.toISOString() } });
      return { id };
    });
  }

  async listPlatformVersions(p: Principal, state?: string): Promise<VersionMeta[]> {
    this.requirePlatform(p, 'platform.market.review');
    return capped(await this.platform.versions(p.memberId, state), MARKET_LIST_CAP);
  }

  private async platformVersion(p: Principal, versionId: string) {
    const v = await this.platform.version(p.memberId, versionId);
    if (v === undefined) throw versionNotFound();
    return v;
  }

  async getPlatformVersion(p: Principal, versionId: string): Promise<VersionView> {
    this.requirePlatform(p, 'platform.market.review');
    return this.tx.inTenant(p.tenantId, async () => {
      const v = await this.platformVersion(p, versionId);
      const { content, ...meta } = v;
      return this.view(p, meta, content, content?.promotion ?? null);
    });
  }

  /**
   * Spec 049 AC2 steps 1–2 (review trial of a pending-review platform version): `platform.market.review` (spec 048), then the
   * database judgement in the caller's own tenant with `p_actor` from the principal only (R155). Any refusal is the one
   * `review-trial-forbidden` (no existence leak); the repository's content fields are empty unless admissible.
   */
  async platformReviewTrialTarget(p: Principal, versionId: string): Promise<PlatformReviewTrialTarget> {
    if (!can(p, 'platform.market.review')) throw reviewTrialForbidden();
    if (this.platform.reviewTrialVersion === undefined) throw new DomainError('unavailable', '创作功能暂不可用，请稍后再试', { publicCode: 'authoring-unavailable' });
    if (!/^[0-9a-f-]{36}$/i.test(versionId)) throw reviewTrialForbidden();
    try {
      return await this.platform.reviewTrialVersion(p.tenantId, p.memberId, versionId);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'forbidden') throw reviewTrialForbidden();
      throw error;
    }
  }

  async getPlatformVersionFile(p: Principal, versionId: string, q: { package: string; version: string; path: string }) {
    this.requirePlatform(p, 'platform.market.review');
    const v = await this.platformVersion(p, versionId);
    return this.readFile(p, v, v.content, () => this.platform.archive(p.memberId, versionId), q);
  }

  async assignPlatformReviewer(p: Principal, versionId: string, reviewerId: string): Promise<void> {
    this.requirePlatform(p, 'platform.market.review');
    await this.tx.inTenant(p.tenantId, async () => {
      const from = await this.platform.assignReviewer(p.memberId, versionId, reviewerId);
      await this.audit.record({ type: 'market.reviewer-changed', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, from, to: reviewerId, fallback: false } });
    });
  }

  async decidePlatformVersion(p: Principal, versionId: string, d: { decision: 'approve' | 'return'; archiveSha256: string; comment?: string }): Promise<void> {
    this.requirePlatform(p, 'platform.market.review');
    const v = await this.platformVersion(p, versionId);
    if (v.reviewerId !== p.memberId) throw versionNotFound();
    const comment = this.checkDecision(v, d);
    await this.tx.inTenant(p.tenantId, async () => {
      // AC6 / AC12: the platform lock, then every tenant that opened the entry (sorted), before the blocks are computed.
      // Security review L4: the platform lock first, then the opening tenants read under it. Openings (single and
      // open-all) also take the platform lock before their tenant lock, so no opening can commit between this read and
      // the block computation; every holder takes the locks in the same order (platform, then tenants by id). Entries with only unpublished versions are not offered for open-all;
      // their versions get blocks here, at publication, for every tenant that opened all.
      if (d.decision === 'approve') {
        await this.tenantRepo.lock([PLATFORM_LOCK]);
        await this.tenantRepo.lock(lockOrder(await this.platform.openingTenants(v.entryId), false));
      }
      const mac = await this.commentMac(p.tenantId, comment);
      const r = await this.platform.decide(p.memberId, versionId, d.decision, d.archiveSha256, comment);
      await this.audit.record({ type: 'market.version-decided', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, sha256: v.sha256, decision: d.decision, ...mac, fallback: false, blockedTenants: r.blocked.length } });
    });
  }

  async recheckPlatformVersion(p: Principal, versionId: string): Promise<void> {
    this.requirePlatform(p, 'platform.market.review');
    const v = await this.platformVersion(p, versionId);
    if (!this.recheckable(v)) throw stateConflict();
    await this.tx.inTenant(p.tenantId, async () => {
      const r = await this.platform.recheck(p.memberId, versionId);
      await this.audit.record({ type: 'market.version-rechecked', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, fromState: r.fromState, rejectCode: r.rejectCode } });
    });
  }

  async withdrawPlatformVersion(p: Principal, versionId: string, w: { reason: string; security: boolean }): Promise<void> {
    this.requirePlatform(p, 'platform.market.review');
    if (this.sensitive(w.reason)) throw textSensitive();
    // Spec 021 review M1: the reason only as the admin tenant's HMAC (the platform table keeps no digest of it).
    const reason = await this.reasonMac(p.tenantId, w.reason);
    const sha = await this.tx.inTenant(p.tenantId, async () => {
      const r = await this.platform.withdraw(p.memberId, versionId, w.reason, w.security);
      await this.audit.record({ type: 'market.version-withdrawn', tenantId: p.tenantId, actor: p.memberId, target: versionId, after: { versionId, sha256: r.sha256, security: w.security, ...reason } });
      return r.sha256;
    });
    if (w.security) await this.onRevoked?.revoked(sha, null).catch((error: unknown) => this.log({ level: 'alert', event: 'market.revocation-apply-failed', error: String(error) }));
  }

  async listPackageRequests(p: Principal) {
    this.requirePlatform(p, 'platform.market.package-decision');
    return capped(await this.platform.requests(p.memberId), MARKET_LIST_CAP);
  }

  /** Spec 045 design 2.4: the established package decisions (decision-level status from the database; at most 1 000). */
  async listPackageDecisions(p: Principal): Promise<PackageDecisionListRow[]> {
    this.requirePlatform(p, 'platform.market.package-decision');
    if (this.platform.decisionsList === undefined) throw new DomainError('unavailable', '市场暂不可用', { publicCode: 'market-unavailable' });
    const rows = capped(await this.platform.decisionsList(p.memberId), PACKAGE_DECISIONS_CAP);
    // Only the allowlisted detail fields (rule / location / count, vulnerability id and severity, script keys) leave.
    return rows.map((r) => ({ ...r, detail: decisionDetailView(r.kind, r.detail) }));
  }

  async createPackageDecision(p: Principal, d: { kind: 'sensitive-exemption' | 'vuln-acceptance' | 'build-approval'; name: string; version: string; integrity: string; detail: Record<string, unknown>; reason: string; compensatingControl?: string; expiresAt?: Date }): Promise<{ id: string; effective: boolean }> {
    this.requirePlatform(p, 'platform.market.package-decision');
    if (this.sensitive(d.reason) || (d.compensatingControl !== undefined && this.sensitive(d.compensatingControl))) throw textSensitive();
    let severity: string | null = null;
    if (d.kind === 'vuln-acceptance') {
      if (d.compensatingControl === undefined || d.expiresAt === undefined) throw new DomainError('invalid', '漏洞接受须填写补偿控制与到期日', { publicCode: 'decision-invalid' });
      if (d.expiresAt.getTime() > this.clock.now().getTime() + 90 * 86_400_000 || d.expiresAt.getTime() <= this.clock.now().getTime()) throw new DomainError('invalid', '漏洞接受的到期日须在 90 天以内', { publicCode: 'decision-invalid' });
      severity = typeof d.detail.severity === 'string' && ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'UNKNOWN'].includes(d.detail.severity) ? d.detail.severity : null;
      if (severity === null || typeof d.detail.id !== 'string' || Object.keys(d.detail).toSorted().join(',') !== 'id,severity') throw new DomainError('invalid', '漏洞接受须给出漏洞编号与级别', { publicCode: 'decision-invalid' });
    }
    const id = randomUUID();
    const sha = detailSha256(d.detail, this.suite.hash);
    return this.tx.inTenant(p.tenantId, async () => {
      const effective = await this.platform.decisionCreate(p.memberId, { id, kind: d.kind, name: d.name, version: d.version, integrity: d.integrity, detail: d.detail, detailSha256: sha, reason: d.reason, compensatingControl: d.compensatingControl ?? null, severity, expiresAt: d.expiresAt ?? null });
      const findings = Array.isArray(d.detail.findings) ? d.detail.findings.length : 0;
      await this.audit.record({ type: 'market.package-decision', tenantId: p.tenantId, actor: p.memberId, target: id, after: { kind: d.kind, name: d.name, version: d.version, integrity: d.integrity, detailSha256: sha, findings, expiresAt: d.expiresAt?.toISOString() ?? null } });
      return { id, effective };
    });
  }

  async confirmPackageDecision(p: Principal, id: string): Promise<void> {
    this.requirePlatform(p, 'platform.market.package-decision');
    await this.tx.inTenant(p.tenantId, async () => {
      const d = await this.platform.decisionConfirm(p.memberId, id);
      await this.audit.record({ type: 'market.package-decision-confirmed', tenantId: p.tenantId, actor: p.memberId, target: id, after: { kind: d.kind, name: d.name, version: d.version, integrity: d.integrity, detailSha256: d.detailSha256 } });
    });
  }

  async revokePackageDecision(p: Principal, id: string): Promise<void> {
    this.requirePlatform(p, 'platform.market.package-decision');
    const affected = await this.tx.inTenant(p.tenantId, async () => {
      const d = await this.platform.decisionRevoke(p.memberId, id);
      const rows = await this.platform.decisionSuspend(id);
      await this.audit.record({ type: 'market.package-decision-revoked', tenantId: p.tenantId, actor: p.memberId, target: id, after: { kind: d.kind, name: d.name, version: d.version, integrity: d.integrity, detailSha256: d.detailSha256, suspended: rows.length } });
      return rows;
    });
    await this.notifySuspended(affected, id);
  }

  /** `market.version-suspended` per affected tenant version (platform versions: the decider's own chain is not involved). */
  async notifySuspended(rows: readonly { tenantId: string | null; versionId: string }[], decisionId: string): Promise<void> {
    for (const r of rows) {
      if (r.tenantId === null) {
        this.log({ level: 'info', event: 'market.version-suspended', versionId: r.versionId, decisionId });
        continue;
      }
      await this.tx.inTenant(r.tenantId, () => Promise.resolve(this.audit.record({ type: 'market.version-suspended', tenantId: r.tenantId!, actor: 'system', target: r.versionId, after: { versionId: r.versionId, decisionId } })))
        .catch((error: unknown) => this.log({ level: 'alert', event: 'audit.write-failed', type: 'market.version-suspended', error: String(error) }));
    }
  }

  /** Every 10 minutes (AC7): lapsed vulnerability acceptances suspend the versions depending on them. */
  async lapseDecisions(): Promise<number> {
    const ids = await this.platform.decisionsLapse();
    for (const id of ids) await this.notifySuspended(await this.platform.decisionSuspend(id), id);
    return ids.length;
  }

  async listRevocationRequests(p: Principal) {
    this.requirePlatform(p, 'platform.market.revocation');
    return capped(await this.platform.revocationRequests(p.memberId), MARKET_LIST_CAP);
  }

  async resolveRevocationRequest(p: Principal, sha256: string, o: { action: 'revoke' | 'dismiss'; reason: string; versionId?: string }): Promise<void> {
    this.requirePlatform(p, 'platform.market.revocation');
    if (this.sensitive(o.reason)) throw textSensitive();
    const reason = o.action === 'revoke' ? await this.reasonMac(p.tenantId, o.reason) : undefined;
    await this.tx.inTenant(p.tenantId, async () => {
      await this.platform.revocationResolve(p.memberId, sha256, o.action, o.versionId ?? null);
      if (o.action === 'revoke') await this.audit.record({ type: 'market.version-withdrawn', tenantId: p.tenantId, actor: p.memberId, target: o.versionId ?? sha256, after: { versionId: o.versionId ?? null, sha256, security: true, ...reason } });
    });
    if (o.action === 'revoke') await this.onRevoked?.revoked(sha256, null).catch((error: unknown) => this.log({ level: 'alert', event: 'market.revocation-apply-failed', error: String(error) }));
  }

  // ── fallback review (AC12: the tenant context comes only from the assignment row) ──

  async listFallbackReviews(p: Principal): Promise<VersionMeta[]> {
    this.requirePlatform(p, 'platform.market.fallback-review');
    return this.platform.fallbackAssignments(p.memberId);
  }

  private async fallback(p: Principal, versionId: string): Promise<{ tenantId: string; versionId: string }> {
    this.requirePlatform(p, 'platform.market.fallback-review');
    const a = await this.platform.fallbackAssignment(p.memberId, versionId);
    if (a === undefined) throw versionNotFound();
    return a;
  }

  async getFallbackReview(p: Principal, versionId: string): Promise<VersionView> {
    const a = await this.fallback(p, versionId);
    const repo = fallbackScope(this.tenantRepo, a);
    return this.tx.inTenant(a.tenantId, async () => {
      const v = (await repo.version(a.tenantId, a.versionId)) ?? (() => { throw versionNotFound(); })();
      const { content, promotedVersionId: _x, ...meta } = v;
      const view = await this.view({ ...p, tenantId: a.tenantId }, { ...meta, tenantId: a.tenantId }, content);
      return view;
    });
  }

  async getFallbackReviewFile(p: Principal, versionId: string, q: { package: string; version: string; path: string }) {
    const a = await this.fallback(p, versionId);
    const repo = fallbackScope(this.tenantRepo, a);
    const v = await this.tx.inTenant(a.tenantId, async () => (await repo.version(a.tenantId, a.versionId)) ?? (() => { throw versionNotFound(); })());
    return this.readFile(p, v, v.content, () => this.tx.inTenant(a.tenantId, () => repo.archive(a.tenantId, v.sha256)), q);
  }

  async decideFallbackReview(p: Principal, versionId: string, d: { decision: 'approve' | 'return'; archiveSha256: string; comment?: string }): Promise<void> {
    const a = await this.fallback(p, versionId);
    const repo = fallbackScope(this.tenantRepo, a);
    const after = await this.tx.inTenant(a.tenantId, async () => {
      const v = (await repo.version(a.tenantId, a.versionId)) ?? (() => { throw versionNotFound(); })();
      if (v.reviewerId !== p.memberId || !v.fallbackReview) throw versionNotFound();
      // Security review (info): the fallback is valid only while the tenant still has no other eligible reviewer.
      if ((await repo.otherTenantAdmins(a.tenantId, v.submittedBy)) > 0) throw new DomainError('conflict', '本单位已有其他租户管理员，请改派审核人', { publicCode: 'reviewer-invalid' });
      const comment = this.checkDecision(v, d);
      // The decision lands in the reviewed tenant's chain: that tenant's HMAC (the reference row copies it).
      const mac = await this.commentMac(a.tenantId, comment);
      await repo.decide(a.tenantId, a.versionId, p.memberId, d.decision, comment);
      const payload = { versionId: a.versionId, sha256: v.sha256, decision: d.decision, ...mac, fallback: true, platformAdminId: p.memberId };
      await this.audit.record({ type: 'market.version-decided', tenantId: a.tenantId, actor: p.memberId, target: a.versionId, after: payload });
      return payload;
    });
    // The reference row in the platform admin's own chain (AC21); the decision itself is already committed.
    await this.tx.inTenant(p.tenantId, () => Promise.resolve(this.audit.record({ type: 'market.version-decided', tenantId: p.tenantId, actor: p.memberId, target: a.versionId, after: { ...after, reference: true, reviewedTenantId: a.tenantId } })))
      .catch((error: unknown) => this.log({ level: 'alert', event: 'audit.write-failed', type: 'market.version-decided', error: String(error) }));
  }

  /** Platform conflict-lock keys exposed for the intake worker and tests. */
  static readonly locks = { platform: PLATFORM_LOCK, tenant: tenantLock };
  static readonly canonical = canonicalJson;
}

/** A ready draft's archive as stored (row hash and size, chunks in order), read inside the author's member transaction. */
export interface StoredDraftArchive {
  sha256: string | null;
  bytes: number | null;
  chunks: Buffer[];
}
const AUTHORED_CHUNK_BYTES = 1024 * 1024;

function reviewerInvalid() {
  return new DomainError('invalid', '审核人不符合要求', { publicCode: 'reviewer-invalid' });
}
export function intakeUnavailable(cause?: unknown) {
  return new DomainError('unavailable', '入库检查暂不可用', { publicCode: 'intake-unavailable', cause });
}

/** Spec 045 design 2.4: the allowlisted fields of a decision's detail (the database never stores matched text). */
const pick = (o: unknown, keys: readonly string[]) => (o !== null && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(keys.filter((k) => Object.hasOwn(o, k)).map((k) => [k, (o as Record<string, unknown>)[k]])) : {});
export function decisionDetailView(kind: string, detail: Record<string, unknown>): Record<string, unknown> {
  if (kind === 'vuln-acceptance') return pick(detail, ['id', 'severity']);
  if (kind === 'build-approval') return Array.isArray(detail.scripts) ? { scripts: detail.scripts.filter((x) => typeof x === 'string') } : {};
  if (kind === 'sensitive-exemption') return Array.isArray(detail.findings) ? { findings: detail.findings.map((f) => pick(f, ['rule', 'path', 'location', 'count', 'package', 'pathSha256'])) } : {};
  return {};
}
