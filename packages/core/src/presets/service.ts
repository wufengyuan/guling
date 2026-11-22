// Spec 036 (ADR-0041): preset drafts, submission, human review, publication, retirement, the space list for new
// sessions and the session-time resolver. Drafts belong to their author: every author read filters by author_id in the
// repository (never fetch-then-compare) and anyone else gets the same 404 as a missing draft (section 10).
import { randomUUID } from 'node:crypto';
import { INTL, type CryptoSuite } from '@guling/crypto';
import type { KernelCapabilities } from '@guling/kernel-port';
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { authorize, can, holdsPresetAuthor, type Principal } from '../authz.ts';
import type { Clock } from '../clock.ts';
import { systemClock } from '../clock.ts';
import { possiblyEgress, spaceConfigOf, type ModelCatalogStore, type SpaceConfig, type SpaceConfigStore } from '../console.ts';
import { DomainError } from '../errors.ts';
import { DEFAULT_MODEL } from '../model-gateway.ts';
import type { TenancyService } from '../tenancy.ts';
import type { InstructionStore, PresetLayer } from '../workspace.ts';
import { presetUnavailableReason, type PresetUnavailableReason } from './capabilities.ts';
import { assertPresetName, assertPresetNote, assertPresetValid, assertRoutesUsable, normalizePresetContent, PRESET_LIMITS, presetContentHash, routeIssues, validatePreset, type CatalogModel, type PresetContent, type PresetIssue } from './model.ts';
import { presetLabel } from './render.ts';
import { checkPresetText } from './text-check.ts';
import type { PresetSessionPlan, PresetSessionResolver } from './types.ts';

export type PresetDraftStatus = 'editing' | 'submitted' | 'published';

export interface PresetDraftRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  authorId: string;
  presetId: string | null;
  name: string | null;
  content: PresetContent;
  contentHash: string;
  status: PresetDraftStatus;
  submittedHash: string | null;
  reviewNote: string | null;
  createdAt: Date;
  updatedAt: Date;
  submittedAt: Date | null;
}

export interface PresetRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  name: string;
  status: 'active' | 'retired';
  currentRevisionId: string;
  endSessionsRequested: boolean;
}

export interface PresetRevisionRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  presetId: string;
  name: string;
  revision: number;
  /** The preset's status now. */
  status: 'active' | 'retired';
  content: PresetContent;
  contentHash: string;
  approvalFallback: boolean;
  publishedAt: Date;
}

export interface NewRevision {
  id: string;
  tenantId: string;
  spaceId: string;
  presetId: string;
  revision: number;
  content: PresetContent;
  contentHash: string;
  authoredBy: string;
  approvedBy: string;
  approvalFallback: boolean;
  sourceDraftId: string;
}

/** Storage port; tenant-scoped under RLS. Author reads filter by author in SQL. Calls inside a transaction join it. */
export interface PresetStore {
  listDrafts(tenantId: string, authorId: string, spaceId?: string): Promise<PresetDraftRecord[]>;
  getDraft(tenantId: string, authorId: string, draftId: string): Promise<PresetDraftRecord | undefined>;
  /** `for update`, the author's own draft. */
  lockOwnDraft(tenantId: string, authorId: string, draftId: string): Promise<PresetDraftRecord | undefined>;
  /** `for update` of a submitted draft in the space written by someone else (the reviewer's lock). */
  lockSubmitted(tenantId: string, spaceId: string, draftId: string, notAuthor: string): Promise<PresetDraftRecord | undefined>;
  countOpenDrafts(tenantId: string, authorId: string, spaceId: string): Promise<number>;
  insertDraft(d: { id: string; tenantId: string; spaceId: string; authorId: string; presetId: string | null; name: string | null; content: PresetContent; contentHash: string }): Promise<PresetDraftRecord>;
  updateDraftContent(tenantId: string, authorId: string, draftId: string, content: PresetContent, contentHash: string): Promise<PresetDraftRecord | undefined>;
  setDraftState(tenantId: string, draftId: string, state: { status: PresetDraftStatus; submittedHash: string | null; reviewNote?: string | null; reviewedBy?: string | null; publishedRevisionId?: string | null; submitted?: boolean }): Promise<PresetDraftRecord>;
  deleteDraft(tenantId: string, authorId: string, draftId: string): Promise<boolean>;
  /** `preset.submitted` audit rows of the author since `since` (daily limit). */
  submissionsSince(tenantId: string, authorId: string, since: Date): Promise<number>;
  listSubmitted(tenantId: string, spaceId: string, notAuthor: string): Promise<PresetDraftRecord[]>;
  getSubmitted(tenantId: string, spaceId: string, draftId: string, notAuthor: string): Promise<PresetDraftRecord | undefined>;
  /** Active members holding space_owner through space_members (regular membership). */
  activeOwners(tenantId: string, spaceId: string): Promise<string[]>;
  getPreset(tenantId: string, spaceId: string, presetId: string): Promise<PresetRecord | undefined>;
  lockPreset(tenantId: string, spaceId: string, presetId: string): Promise<PresetRecord | undefined>;
  lockPresetByName(tenantId: string, spaceId: string, name: string): Promise<PresetRecord | undefined>;
  countActive(tenantId: string, spaceId: string): Promise<number>;
  maxRevision(tenantId: string, presetId: string): Promise<number>;
  insertPreset(p: { id: string; tenantId: string; spaceId: string; name: string; currentRevisionId: string }): Promise<void>;
  insertRevision(r: NewRevision): Promise<void>;
  setCurrentRevision(tenantId: string, presetId: string, revisionId: string): Promise<void>;
  retire(tenantId: string, presetId: string, by: string, reason: string, endSessions: boolean): Promise<void>;
  requestEndSessions(tenantId: string, presetId: string): Promise<void>;
  /** Current revisions of the space's active presets. */
  activeRevisions(tenantId: string, spaceId: string): Promise<PresetRevisionRecord[]>;
  /** Current revision of the named preset (any status). */
  currentByName(tenantId: string, spaceId: string, name: string): Promise<PresetRevisionRecord | undefined>;
  listRevisions(tenantId: string, presetId: string): Promise<PresetRevisionRecord[]>;
  getRevision(tenantId: string, revisionId: string): Promise<PresetRevisionRecord | undefined>;
  /** `select status from presets … for share` (activation re-check, AC10). */
  statusForShare(tenantId: string, presetId: string): Promise<'active' | 'retired' | undefined>;
  /** Live root sessions using any revision of the preset. */
  sessionsOfPreset(tenantId: string, presetId: string): Promise<string[]>;
  /** Live draft-trial sessions, filtered. */
  trialSessions(tenantId: string, filter: { memberId?: string; spaceId?: string; draftId?: string }): Promise<string[]>;
  /** Live sessions of presets with end_sessions_requested (sweeper, AC10). */
  sessionsOfRetiredPresets(tenantId: string): Promise<string[]>;
  /** Live trial sessions whose author no longer holds developer / space_owner through space_members (AC6). */
  trialSessionsAuthorLost(tenantId: string): Promise<string[]>;
  /** Live trial sessions whose draft was deleted (the post-commit close failed or the server crashed; L3). */
  trialSessionsWithoutDraft(tenantId: string): Promise<string[]>;
  /** `pg_advisory_xact_lock` per member for the trial limit (L5). */
  lockMemberTrials(tenantId: string, memberId: string): Promise<void>;
  /** Whether the revision's preset has end_sessions_requested (L7). */
  endRequestedForRevision(tenantId: string, revisionId: string): Promise<boolean>;
  /** `preset_sweep_tenants()`: tenant ids only. */
  sweepTenants(): Promise<string[]>;
  /** Spaces with recent preset sessions and the directory names live sessions use there (cleanup, AC5). */
  presetDirsInUse(tenantId: string): Promise<{ spaceId: string; inUse: string[] }[]>;
}

export type { PresetSessionPlan, PresetSessionResolver } from './types.ts';

/** Closing sessions (SessionService.closeSessions). */
export interface PresetSessionCloser {
  closeSessions(tenantId: string, ids: readonly string[], reason: 'preset-retired' | 'trial-author-lost' | 'draft-deleted'): Promise<number>;
}

export interface WorkspaceCleaner {
  cleanupPresetDirs(tenantId: string, spaceId: string, inUse: ReadonlySet<string>, now: number): Promise<number>;
}

export interface PresetSummary {
  name: string;
  presetId: string | null;
  title: string;
  description: string;
  revision: number | null;
  publishedAt: string | null;
  routes: { orchestrator: { name: string; egress: boolean }; executor?: { name: string; egress: boolean } };
  tools: string[];
  instructions: string;
  available: boolean;
  unavailableReason?: PresetUnavailableReason | 'route-unavailable';
}

export interface PresetReviewDto {
  draftId: string;
  spaceId: string;
  kind: 'new' | 'revision';
  name: string | null;
  title: string;
  submittedAt: string;
  fallback: boolean;
  content?: PresetContent;
  contentHash?: string;
  models?: { name: string; egress: boolean }[];
  issues?: PresetIssue[];
  current?: PresetContent | null;
  spaceInstructions?: string;
  tenantInstructions?: string;
}

const MAX_OPEN_DRAFTS = 10;
const MAX_SUBMISSIONS_PER_DAY = 20;
const MAX_ACTIVE_PRESETS = 20;
const MAX_TRIAL_SESSIONS = 2;
const notFound = () => new DomainError('not-found', 'preset 不存在', { publicCode: 'preset-not-found' });

export class PresetService implements PresetSessionResolver {
  private readonly store: PresetStore;
  private readonly configs: Pick<SpaceConfigStore, 'read'>;
  private readonly models: Pick<ModelCatalogStore, 'list'>;
  private readonly instructions: Pick<InstructionStore, 'get'>;
  private readonly tenancy: TenancyService;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly clock: Clock;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly capabilitiesFor: (tenantId: string, spaceId: string) => Promise<KernelCapabilities | undefined>;
  private closer: PresetSessionCloser | undefined;
  private cleaner: WorkspaceCleaner | undefined;
  private sweeper: ReturnType<typeof setInterval> | undefined;
  private lastCleanup = 0;
  private readonly suite: CryptoSuite;
  private readonly presetReview: ((tenantId: string, text: string) => Promise<{ verdict: 'ok' | 'flagged'; categories: string[] }>) | undefined;

  constructor(deps: {
    store: PresetStore;
    configs: Pick<SpaceConfigStore, 'read'>;
    models: Pick<ModelCatalogStore, 'list'>;
    instructions: Pick<InstructionStore, 'get'>;
    tenancy: TenancyService;
    audit: AuditSink;
    tx?: Transactor;
    clock?: Clock;
    log?: (event: Record<string, unknown>) => void;
    /** The space's kernel capabilities (availability in the new-session dialog); undefined = unknown kernel. */
    capabilitiesFor: (tenantId: string, spaceId: string) => Promise<KernelCapabilities | undefined>;
    /** The deployment suite (spec 021 table A A9: preset content digests); default intl. */
    suite?: CryptoSuite;
    /**
     * Spec 022 AC14 (R100): the local supervisor's `pr1` review through the model gateway; rejects when unavailable.
     * It can only veto: `ok` lets the draft be submitted, approval stays human.
     */
    presetReview?: (tenantId: string, text: string) => Promise<{ verdict: 'ok' | 'flagged'; categories: string[] }>;
  }) {
    this.suite = deps.suite ?? INTL;
    this.presetReview = deps.presetReview;
    this.store = deps.store;
    this.configs = deps.configs;
    this.models = deps.models;
    this.instructions = deps.instructions;
    this.tenancy = deps.tenancy;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => undefined);
    this.capabilitiesFor = deps.capabilitiesFor;
  }

  /** Session closing and directory cleanup are attached after construction (SessionService depends on this service). */
  attach(closer: PresetSessionCloser, cleaner?: WorkspaceCleaner): void {
    this.closer = closer;
    this.cleaner = cleaner;
  }

  private async spaceOf(tenantId: string, spaceId: string): Promise<SpaceConfig> {
    const raw = await this.configs.read(tenantId, spaceId);
    if (raw === undefined) throw notFound();
    return spaceConfigOf(raw.raw);
  }

  private async catalogOf(tenantId: string): Promise<CatalogModel[]> {
    return (await this.models.list(tenantId)).map((m) => ({ name: m.name, egress: m.egress, backend: m.backend }));
  }

  /** The author's own draft in a space where they still hold preset.author; anything else is the same 404. */
  private async ownDraft(p: Principal, draftId: string, lock = false): Promise<PresetDraftRecord> {
    const d = lock ? await this.store.lockOwnDraft(p.tenantId, p.memberId, draftId) : await this.store.getDraft(p.tenantId, p.memberId, draftId);
    if (d === undefined || !holdsPresetAuthor(p, d.spaceId)) throw notFound();
    return d;
  }

  async listMyDrafts(p: Principal, spaceId?: string): Promise<PresetDraftRecord[]> {
    // Only drafts of spaces where the caller still holds the author role (a lost role makes them inaccessible, not deleted).
    return (await this.store.listDrafts(p.tenantId, p.memberId, spaceId)).filter((d) => holdsPresetAuthor(p, d.spaceId));
  }

  async getDraft(p: Principal, draftId: string): Promise<PresetDraftRecord> {
    return this.ownDraft(p, draftId);
  }

  async createDraft(p: Principal, input: { spaceId: string; presetId?: string; name?: string; content: PresetContent }): Promise<PresetDraftRecord> {
    authorize(p, 'preset.author', { spaceId: input.spaceId });
    if ((input.presetId === undefined) === (input.name === undefined)) throw new DomainError('invalid', '新 preset 填写名称，修订已发布的 preset 选择 preset，二者恰选其一', { publicCode: 'preset-content-invalid' });
    if (input.name !== undefined) assertPresetName(input.name);
    const space = await this.spaceOf(p.tenantId, input.spaceId);
    assertPresetValid(input.content, space, await this.catalogOf(p.tenantId));
    const content = normalizePresetContent(input.content);
    const contentHash = presetContentHash(content, this.suite.hash);
    return this.tx.inTenant(p.tenantId, async () => {
      if (input.presetId !== undefined) {
        const preset = await this.store.getPreset(p.tenantId, input.spaceId, input.presetId);
        if (preset === undefined) throw notFound();
        if (preset.status !== 'active') throw new DomainError('conflict', '该 preset 已停用', { publicCode: 'preset-retired' });
      }
      if ((await this.store.countOpenDrafts(p.tenantId, p.memberId, input.spaceId)) >= MAX_OPEN_DRAFTS) throw new DomainError('conflict', `每个空间最多 ${MAX_OPEN_DRAFTS} 个草稿`, { publicCode: 'preset-limit' });
      const draft = await this.store.insertDraft({ id: randomUUID(), tenantId: p.tenantId, spaceId: input.spaceId, authorId: p.memberId, presetId: input.presetId ?? null, name: input.name ?? null, content, contentHash });
      await this.audit.record({ type: 'preset.draft-created', tenantId: p.tenantId, actor: p.memberId, target: draft.id, after: { draftId: draft.id, spaceId: input.spaceId, ...(input.presetId ? { presetId: input.presetId } : {}), contentHash } });
      return draft;
    });
  }

  async replaceDraft(p: Principal, draftId: string, raw: PresetContent): Promise<PresetDraftRecord> {
    const current = await this.ownDraft(p, draftId);
    assertPresetValid(raw, await this.spaceOf(p.tenantId, current.spaceId), await this.catalogOf(p.tenantId));
    const content = normalizePresetContent(raw);
    const contentHash = presetContentHash(content, this.suite.hash);
    return this.tx.inTenant(p.tenantId, async () => {
      const d = await this.ownDraft(p, draftId, true);
      if (d.status !== 'editing') throw new DomainError('conflict', d.status === 'submitted' ? '草稿已提交审核，撤回后才能修改' : '已发布的草稿不能修改', { publicCode: 'preset-draft-locked' });
      const updated = (await this.store.updateDraftContent(p.tenantId, p.memberId, draftId, content, contentHash))!;
      await this.audit.record({ type: 'preset.draft-updated', tenantId: p.tenantId, actor: p.memberId, target: draftId, after: { draftId, spaceId: d.spaceId, contentHash } });
      return updated;
    });
  }

  async deleteDraft(p: Principal, draftId: string): Promise<void> {
    const trial = await this.tx.inTenant(p.tenantId, async () => {
      const d = await this.ownDraft(p, draftId, true);
      if (d.status === 'published') throw new DomainError('conflict', '已发布的草稿保留为历史，不能删除', { publicCode: 'preset-draft-locked' });
      // Its live trial sessions are closed after commit (the row's foreign key then clears preset_draft_id).
      const sessions = await this.store.trialSessions(p.tenantId, { draftId });
      await this.store.deleteDraft(p.tenantId, p.memberId, draftId);
      await this.audit.record({ type: 'preset.draft-deleted', tenantId: p.tenantId, actor: p.memberId, target: draftId, after: { draftId, spaceId: d.spaceId, closedTrialSessions: sessions.length } });
      return sessions;
    });
    if (trial.length > 0) await this.closer?.closeSessions(p.tenantId, trial, 'draft-deleted');
  }

  async checkDraft(p: Principal, draftId: string): Promise<PresetIssue[]> {
    const d = await this.ownDraft(p, draftId);
    return validatePreset(d.content, await this.spaceOf(p.tenantId, d.spaceId), await this.catalogOf(p.tenantId));
  }

  /**
   * AC8: hash, every AC1 check (incl. reviewer-directed text), the revised preset still active, daily limit; then (spec
   * 022 AC14) the `pr1` review outside the transaction: flagged → back to the author with the categories, unavailable →
   * 503 and the draft stays editing. `ok` only lets the draft into `submitted`.
   */
  async submit(p: Principal, draftId: string, contentHash: string): Promise<PresetDraftRecord> {
    const pre = await this.ownDraft(p, draftId);
    const space = await this.spaceOf(p.tenantId, pre.spaceId);
    const catalog = await this.catalogOf(p.tenantId);
    let reviewedHash: string | undefined;
    if (this.presetReview !== undefined) {
      // Security review M2: a failed precondition is a conflict, never a submission without review.
      if (pre.status !== 'editing') throw new DomainError('conflict', '只有编辑中的草稿可以提交', { publicCode: 'preset-draft-locked' });
      if (pre.contentHash !== contentHash) throw new DomainError('conflict', '草稿已被修改，请刷新后再提交', { publicCode: 'preset-hash-mismatch' });
      assertPresetValid(pre.content, space, catalog);
      reviewedHash = pre.contentHash;
      let verdict: { verdict: 'ok' | 'flagged'; categories: string[] };
      try {
        verdict = await this.presetReview(p.tenantId, `标题：${pre.content.title}\n描述：${pre.content.description}\n说明：\n${pre.content.instructions}`);
      } catch {
        throw new DomainError('unavailable', 'preset 复核暂不可用，草稿仍可编辑，请稍后再提交', { publicCode: 'preset-review-unavailable' });
      }
      if (verdict.verdict === 'flagged') throw new DomainError('invalid', `preset 复核未通过，请修改说明后再提交（类别：${verdict.categories.join('、')}）`, { publicCode: 'preset-review-flagged', details: verdict.categories });
    }
    return this.tx.inTenant(p.tenantId, async () => {
      const d = await this.ownDraft(p, draftId, true);
      if (d.status !== 'editing') throw new DomainError('conflict', '只有编辑中的草稿可以提交', { publicCode: 'preset-draft-locked' });
      if (d.contentHash !== contentHash) throw new DomainError('conflict', '草稿已被修改，请刷新后再提交', { publicCode: 'preset-hash-mismatch' });
      // The content the supervisor reviewed is the content submitted (security review M2).
      if (reviewedHash !== undefined && d.contentHash !== reviewedHash) throw new DomainError('conflict', '草稿在复核期间被修改，请重新提交', { publicCode: 'preset-hash-mismatch' });
      assertPresetValid(d.content, space, catalog);
      if (d.presetId !== null) {
        const preset = await this.store.getPreset(p.tenantId, d.spaceId, d.presetId);
        if (preset?.status !== 'active') throw new DomainError('conflict', '修订的 preset 已停用', { publicCode: 'preset-retired' });
      }
      const since = new Date(this.clock.now().getTime() - 86_400_000);
      if ((await this.store.submissionsSince(p.tenantId, p.memberId, since)) >= MAX_SUBMISSIONS_PER_DAY) throw new DomainError('rate-limited', `每天最多提交 ${MAX_SUBMISSIONS_PER_DAY} 次`, { publicCode: 'preset-limit' });
      const updated = await this.store.setDraftState(p.tenantId, draftId, { status: 'submitted', submittedHash: d.contentHash, reviewNote: null, submitted: true });
      await this.audit.record({ type: 'preset.submitted', tenantId: p.tenantId, actor: p.memberId, target: draftId, after: { draftId, contentHash: d.contentHash } });
      return updated;
    });
  }

  async withdraw(p: Principal, draftId: string): Promise<PresetDraftRecord> {
    return this.tx.inTenant(p.tenantId, async () => {
      const d = await this.ownDraft(p, draftId, true);
      if (d.status !== 'submitted') throw new DomainError('conflict', '只有已提交的草稿可以撤回', { publicCode: 'preset-draft-locked' });
      const updated = await this.store.setDraftState(p.tenantId, draftId, { status: 'editing', submittedHash: null });
      await this.audit.record({ type: 'preset.withdrawn', tenantId: p.tenantId, actor: p.memberId, target: draftId, after: { draftId, contentHash: d.contentHash } });
      return updated;
    });
  }

  /**
   * isReviewerOf (section 7): a regular, active space_owner of the space other than the author; or a tenant admin (not the
   * author) when the space has no active space_owner besides the author (fallback). Undefined = not a reviewer.
   */
  private async reviewerKind(p: Principal, spaceId: string, authorId: string | undefined): Promise<'owner' | 'fallback' | undefined> {
    if (authorId !== undefined && p.memberId === authorId) return undefined;
    const ownsSpace = p.memberships?.has(spaceId) === true && (p.spaceRoles.get(spaceId) ?? []).includes('space_owner');
    if (ownsSpace) return 'owner';
    if (!p.tenantRoles.includes('tenant_admin')) return undefined;
    const others = (await this.store.activeOwners(p.tenantId, spaceId)).filter((id) => id !== authorId);
    return others.length === 0 ? 'fallback' : undefined;
  }

  async listReviews(p: Principal, spaceId: string): Promise<PresetReviewDto[]> {
    const drafts = await this.store.listSubmitted(p.tenantId, spaceId, p.memberId);
    const out: PresetReviewDto[] = [];
    // A reviewer of none of them gets 404 (no hint whether drafts exist): owners see all, admins only fallback ones.
    const anyRole = (await this.reviewerKind(p, spaceId, undefined)) !== undefined || p.tenantRoles.includes('tenant_admin');
    if (!anyRole) throw notFound();
    for (const d of drafts) {
      const kind = await this.reviewerKind(p, spaceId, d.authorId);
      if (kind !== undefined) out.push(this.reviewHead(d, kind));
    }
    return out;
  }

  private reviewHead(d: PresetDraftRecord, kind: 'owner' | 'fallback'): PresetReviewDto {
    return { draftId: d.id, spaceId: d.spaceId, kind: d.presetId === null ? 'new' : 'revision', name: d.name, title: d.content.title, submittedAt: (d.submittedAt ?? d.updatedAt).toISOString(), fallback: kind === 'fallback' };
  }

  async getReview(p: Principal, spaceId: string, draftId: string): Promise<PresetReviewDto> {
    const d = await this.store.getSubmitted(p.tenantId, spaceId, draftId, p.memberId);
    const kind = d === undefined ? undefined : await this.reviewerKind(p, spaceId, d.authorId);
    if (d === undefined || kind === undefined) throw notFound();
    const space = await this.spaceOf(p.tenantId, spaceId);
    const catalog = await this.catalogOf(p.tenantId);
    const current = d.presetId === null ? undefined : await this.store.getPreset(p.tenantId, spaceId, d.presetId);
    const currentRevision = current === undefined ? undefined : await this.store.getRevision(p.tenantId, current.currentRevisionId);
    return {
      ...this.reviewHead(d, kind),
      content: d.content,
      contentHash: d.submittedHash ?? d.contentHash,
      models: this.modelsOf(d.content.routes, space, catalog),
      issues: validatePreset(d.content, space, catalog),
      current: currentRevision?.content ?? null,
      spaceInstructions: (await this.instructions.get(p.tenantId, 'space', spaceId)) ?? '',
      tenantInstructions: (await this.instructions.get(p.tenantId, 'tenant', p.tenantId)) ?? '',
    };
  }

  private egressOf(name: string, catalog: readonly CatalogModel[]): boolean {
    if (name === DEFAULT_MODEL) return false;
    const m = catalog.find((c) => c.name === name);
    return m === undefined ? true : possiblyEgress(m);
  }

  private modelsOf(routes: PresetContent['routes'], space: SpaceConfig, catalog: readonly CatalogModel[]): { name: string; egress: boolean }[] {
    const orchestrator = routes.orchestrator ?? space.modelRoute.orchestrator ?? DEFAULT_MODEL;
    const executor = routes.executor ?? space.modelRoute.executor;
    return [orchestrator, ...(executor === undefined ? [] : [executor])].map((name) => ({ name, egress: this.egressOf(name, catalog) }));
  }

  /** AC9: one transaction, draft and preset rows locked, every condition re-checked, immutable revision, audit or rollback. */
  async approve(p: Principal, spaceId: string, draftId: string, contentHash: string): Promise<PresetRevisionRecord> {
    const space = await this.spaceOf(p.tenantId, spaceId);
    const catalog = await this.catalogOf(p.tenantId);
    const revisionId = await this.tx.inTenant(p.tenantId, async () => {
      const d = await this.store.lockSubmitted(p.tenantId, spaceId, draftId, p.memberId);
      const kind = d === undefined ? undefined : await this.reviewerKind(p, spaceId, d.authorId);
      if (d === undefined || kind === undefined) throw notFound();
      if (d.status !== 'submitted') throw new DomainError('conflict', '该草稿不在待审核状态', { publicCode: 'preset-draft-locked' });
      if (d.submittedHash !== contentHash) throw new DomainError('conflict', '草稿内容与提交时不一致，请刷新后重新审核', { publicCode: 'preset-hash-mismatch' });
      // The row's content must still hash to what was submitted (security review L1; the database also freezes it).
      if (presetContentHash(d.content, this.suite.hash) !== d.submittedHash) {
        this.log({ level: 'alert', event: 'preset.hash-drift', tenantId: p.tenantId, draftId });
        throw new DomainError('conflict', '草稿内容与提交时不一致，请刷新后重新审核', { publicCode: 'preset-hash-mismatch' });
      }
      const author = await this.tenancy.principal(p.tenantId, d.authorId).catch(() => undefined);
      if (author === undefined || author.member.status !== 'active' || !holdsPresetAuthor(author, spaceId)) throw new DomainError('conflict', '作者已不是本空间的开发者或负责人，不能发布');
      assertPresetValid(d.content, space, catalog);
      let presetId: string;
      let presetName: string;
      let revision: number;
      const id = randomUUID();
      if (d.presetId !== null) {
        const preset = await this.store.lockPreset(p.tenantId, spaceId, d.presetId);
        if (preset === undefined) throw notFound();
        if (preset.status !== 'active') throw new DomainError('conflict', '修订的 preset 已停用', { publicCode: 'preset-retired' });
        presetId = preset.id;
        presetName = preset.name;
        revision = (await this.store.maxRevision(p.tenantId, presetId)) + 1;
        await this.store.insertRevision({ id, tenantId: p.tenantId, spaceId, presetId, revision, content: d.content, contentHash: d.submittedHash, authoredBy: d.authorId, approvedBy: p.memberId, approvalFallback: kind === 'fallback', sourceDraftId: d.id });
        await this.store.setCurrentRevision(p.tenantId, presetId, id);
      } else {
        if ((await this.store.lockPresetByName(p.tenantId, spaceId, d.name!)) !== undefined) throw new DomainError('conflict', '该名称已被本空间的其他 preset 使用', { publicCode: 'preset-name-taken' });
        if ((await this.store.countActive(p.tenantId, spaceId)) >= MAX_ACTIVE_PRESETS) throw new DomainError('conflict', `每个空间最多 ${MAX_ACTIVE_PRESETS} 个启用中的 preset`, { publicCode: 'preset-limit' });
        presetId = randomUUID();
        presetName = d.name!;
        revision = 1;
        // The preset points at its first revision; the deferred foreign key is checked at commit.
        // A concurrent approval of the same new name loses on the unique key (security review L5).
        await this.store.insertPreset({ id: presetId, tenantId: p.tenantId, spaceId, name: d.name!, currentRevisionId: id }).catch((error: unknown) => {
          if ((error as { code?: string }).code === '23505') throw new DomainError('conflict', '该名称已被本空间的其他 preset 使用', { publicCode: 'preset-name-taken' });
          throw error;
        });
        await this.store.insertRevision({ id, tenantId: p.tenantId, spaceId, presetId, revision, content: d.content, contentHash: d.submittedHash, authoredBy: d.authorId, approvedBy: p.memberId, approvalFallback: kind === 'fallback', sourceDraftId: d.id });
      }
      await this.store.setDraftState(p.tenantId, draftId, { status: 'published', submittedHash: null, reviewedBy: p.memberId, publishedRevisionId: id });
      await this.audit.record({
        type: 'preset.published',
        tenantId: p.tenantId,
        actor: p.memberId,
        target: presetId,
        after: { presetId, name: presetName, revision, contentHash: d.submittedHash, authorId: d.authorId, ...(kind === 'fallback' ? { fallback: 'tenant_admin' } : {}), routes: this.modelsOf(d.content.routes, space, catalog), toolsCount: d.content.tools.length },
      });
      return id;
    });
    return (await this.store.getRevision(p.tenantId, revisionId))!;
  }

  async reject(p: Principal, spaceId: string, draftId: string, note: string): Promise<void> {
    assertPresetNote(note, '意见', PRESET_LIMITS.noteChars);
    await this.tx.inTenant(p.tenantId, async () => {
      const d = await this.store.lockSubmitted(p.tenantId, spaceId, draftId, p.memberId);
      const kind = d === undefined ? undefined : await this.reviewerKind(p, spaceId, d.authorId);
      if (d === undefined || kind === undefined) throw notFound();
      if (d.status !== 'submitted') throw new DomainError('conflict', '该草稿不在待审核状态', { publicCode: 'preset-draft-locked' });
      await this.store.setDraftState(p.tenantId, draftId, { status: 'editing', submittedHash: null, reviewNote: note, reviewedBy: p.memberId });
      await this.audit.record({ type: 'preset.rejected', tenantId: p.tenantId, actor: p.memberId, target: draftId, after: { draftId, by: 'member', noteLength: [...note].length, ...(kind === 'fallback' ? { fallback: 'tenant_admin' } : {}) } });
    });
  }

  /** AC10: retire, optionally ending the sessions that use it (now, and by the sweeper should the server crash). */
  async retire(p: Principal, spaceId: string, presetId: string, reason: string, endSessions: boolean): Promise<{ closed: number }> {
    if (!can(p, 'preset.retire', { spaceId })) throw notFound();
    assertPresetNote(reason, '停用原因', PRESET_LIMITS.reasonChars);
    await this.tx.inTenant(p.tenantId, async () => {
      const preset = await this.store.lockPreset(p.tenantId, spaceId, presetId);
      if (preset === undefined) throw notFound();
      if (preset.status === 'retired') {
        // Idempotent: a second call only sets the end-sessions request.
        if (endSessions && !preset.endSessionsRequested) await this.store.requestEndSessions(p.tenantId, presetId);
      } else await this.store.retire(p.tenantId, presetId, p.memberId, reason, endSessions);
      await this.audit.record({ type: 'preset.retired', tenantId: p.tenantId, actor: p.memberId, target: presetId, after: { presetId, reasonLength: [...reason].length, endSessions, again: preset.status === 'retired' } });
    });
    if (!endSessions || this.closer === undefined) return { closed: 0 };
    const ids = await this.store.sessionsOfPreset(p.tenantId, presetId);
    let closed = 0;
    for (let i = 0; i < ids.length; i += 50) closed += await this.closer.closeSessions(p.tenantId, ids.slice(i, i + 50), 'preset-retired');
    return { closed };
  }

  /** AC11: "default" first, then the current revision of each active preset with its full instructions. */
  async listSpacePresets(p: Principal, spaceId: string): Promise<PresetSummary[]> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    const space = await this.spaceOf(p.tenantId, spaceId);
    const catalog = await this.catalogOf(p.tenantId);
    const caps = await this.capabilitiesFor(p.tenantId, spaceId);
    const defaultModel = space.modelRoute.orchestrator ?? DEFAULT_MODEL;
    const model = (name: string) => ({ name, egress: this.egressOf(name, catalog) });
    const routesOf = (r: PresetContent['routes']) => {
      const executor = r.executor ?? space.modelRoute.executor;
      return { orchestrator: model(r.orchestrator ?? defaultModel), ...(executor === undefined ? {} : { executor: model(executor) }) };
    };
    const out: PresetSummary[] = [{ name: 'default', presetId: null, title: '默认', description: '空间默认配置', revision: null, publishedAt: null, routes: routesOf({}), tools: [], instructions: '', available: true }];
    for (const r of await this.store.activeRevisions(p.tenantId, spaceId)) {
      let reason: PresetSummary['unavailableReason'] = caps === undefined ? 'instructions-unsupported' : presetUnavailableReason(caps, defaultModel, r.content.routes);
      if (reason === undefined && routeIssues(r.content.routes, space, catalog).length > 0) reason = 'route-unavailable';
      out.push({ name: r.name, presetId: r.presetId, title: r.content.title, description: r.content.description, revision: r.revision, publishedAt: r.publishedAt.toISOString(), routes: routesOf(r.content.routes), tools: r.content.tools, instructions: r.content.instructions, available: reason === undefined, ...(reason === undefined ? {} : { unavailableReason: reason }) });
    }
    return out;
  }

  /** Version history (incl. retired presets and full text): developers / owners of the space, tenant admins, auditors. */
  async listRevisions(p: Principal, spaceId: string, presetId: string): Promise<(PresetRevisionRecord & { toolsNotAllowed: number })[]> {
    if (!can(p, 'preset.history', { spaceId })) throw notFound();
    if ((await this.store.getPreset(p.tenantId, spaceId, presetId)) === undefined) throw notFound();
    const space = await this.spaceOf(p.tenantId, spaceId);
    const allowed = new Set(Object.values(space.toolAllowlist).flat());
    return (await this.store.listRevisions(p.tenantId, presetId)).map((r) => ({ ...r, toolsNotAllowed: r.content.tools.filter((t) => !allowed.has(t)).length }));
  }

  async getRevision(p: Principal, spaceId: string, presetId: string, revisionId: string): Promise<PresetRevisionRecord & { toolsNotAllowed: number }> {
    const found = (await this.listRevisions(p, spaceId, presetId)).find((r) => r.id === revisionId);
    if (found === undefined) throw notFound();
    return found;
  }

  // ── session-time resolver (SessionService) ──────────────────────────

  async resolveForSession(p: Principal, spaceId: string, input: { preset?: string; presetDraftId?: string }): Promise<PresetSessionPlan | undefined> {
    const named = input.preset !== undefined && input.preset !== 'default';
    if (named && input.presetDraftId !== undefined) throw new DomainError('invalid', 'preset 与草稿只能选其一');
    if (!named && input.presetDraftId === undefined) return undefined;
    const space = await this.spaceOf(p.tenantId, spaceId);
    const catalog = await this.catalogOf(p.tenantId);
    if (input.presetDraftId !== undefined) {
      // M2: the author's own draft in THIS space, still holding preset.author; anything else is the same 404.
      const d = await this.store.getDraft(p.tenantId, p.memberId, input.presetDraftId);
      if (d === undefined || d.spaceId !== spaceId || !holdsPresetAuthor(p, spaceId) || d.status === 'published') throw notFound();
      const issues = validatePreset(d.content, space, catalog).filter((i) => i.code !== 'preset-route-not-allowed');
      if (issues.length > 0) throw new DomainError('invalid', issues.map((i) => i.message).join('；'), { publicCode: issues[0]!.code });
      assertRoutesUsable(d.content.routes, space, catalog);
      if ((await this.store.trialSessions(p.tenantId, { memberId: p.memberId })).length >= MAX_TRIAL_SESSIONS) throw new DomainError('rate-limited', `同时最多 ${MAX_TRIAL_SESSIONS} 个试跑会话，请先结束其他试跑会话`, { publicCode: 'preset-trial-limit' });
      return { kind: 'draft', draftId: d.id, content: d.content, layer: { title: d.content.title, label: presetLabel({ kind: 'draft' }), instructions: d.content.instructions } };
    }
    const r = await this.store.currentByName(p.tenantId, spaceId, input.preset!);
    if (r === undefined) throw new DomainError('conflict', '该 preset 不存在', { publicCode: 'preset-not-found' });
    if (r.status !== 'active') throw new DomainError('conflict', '该 preset 已停用', { publicCode: 'preset-retired' });
    // Rules may have tightened since publication: refuse to render (AC5).
    const blocked = [...checkPresetText(r.content.title, '标题', {}), ...checkPresetText(r.content.description, '描述', {}), ...checkPresetText(r.content.instructions, '说明', {})];
    if (blocked.length > 0) {
      this.log({ level: 'alert', event: 'preset.render-blocked', tenantId: p.tenantId, spaceId, presetId: r.presetId });
      throw new DomainError('conflict', '该 preset 的说明未通过当前的检查规则，请联系空间负责人', { publicCode: 'preset-content-blocked' });
    }
    assertRoutesUsable(r.content.routes, space, catalog);
    return { kind: 'published', presetId: r.presetId, revisionId: r.id, name: r.name, revision: r.revision, content: r.content, layer: { title: r.content.title, label: presetLabel({ kind: 'published', name: r.name, revision: r.revision }), instructions: r.content.instructions } };
  }

  /**
   * Inside the session insert transaction: a per-member advisory lock serialises the trial limit check with the insert
   * (security review L5), so two concurrent trial requests cannot both pass the count.
   */
  async assertTrialCapacity(tenantId: string, memberId: string): Promise<void> {
    await this.store.lockMemberTrials(tenantId, memberId);
    if ((await this.store.trialSessions(tenantId, { memberId })).length >= MAX_TRIAL_SESSIONS) throw new DomainError('rate-limited', `同时最多 ${MAX_TRIAL_SESSIONS} 个试跑会话，请先结束其他试跑会话`, { publicCode: 'preset-trial-limit' });
  }

  /** In-place recovery (security review L7): a session of a preset retired with endSessions is closed, not resumed. */
  async endRequested(tenantId: string, revisionId: string): Promise<boolean> {
    return this.store.endRequestedForRevision(tenantId, revisionId);
  }

  async assertActiveForShare(tenantId: string, presetId: string): Promise<void> {
    if ((await this.store.statusForShare(tenantId, presetId)) !== 'active') throw new DomainError('conflict', '该 preset 已停用', { publicCode: 'preset-retired' });
  }

  async layerFor(s: { tenantId: string; memberId: string; presetRevisionId: string | null; presetDraftId: string | null }): Promise<PresetLayer | undefined> {
    if (s.presetRevisionId !== null) {
      const r = await this.store.getRevision(s.tenantId, s.presetRevisionId);
      return r === undefined ? undefined : { title: r.content.title, label: presetLabel({ kind: 'published', name: r.name, revision: r.revision }), instructions: r.content.instructions };
    }
    if (s.presetDraftId === null) return undefined;
    const d = await this.store.getDraft(s.tenantId, s.memberId, s.presetDraftId);
    return d === undefined ? undefined : { title: d.content.title, label: presetLabel({ kind: 'draft' }), instructions: d.content.instructions };
  }

  async activeLayers(tenantId: string, spaceId: string): Promise<PresetLayer[]> {
    const out: PresetLayer[] = [];
    for (const r of await this.store.activeRevisions(tenantId, spaceId)) {
      // A preset whose text now trips a rule is never rendered (AC5): it is left out of the composition too.
      if ([...checkPresetText(r.content.title, '标题', {}), ...checkPresetText(r.content.instructions, '说明', {})].length > 0) continue;
      out.push({ title: r.content.title, label: presetLabel({ kind: 'published', name: r.name, revision: r.revision }), instructions: r.content.instructions });
    }
    return out;
  }

  async activeRoutes(tenantId: string, spaceId: string): Promise<string[]> {
    const routes = (await this.store.activeRevisions(tenantId, spaceId)).flatMap((r) => [r.content.routes.orchestrator, r.content.routes.executor]);
    return [...new Set(routes.filter((n): n is string => n !== undefined))].toSorted();
  }

  // ── closing on lost roles, retirement sweeper, directory cleanup ──────

  /** After a member's space roles changed (TenancyService hook): a lost author role ends their trial sessions there. */
  async onSpaceRolesChanged(tenantId: string, spaceId: string, memberId: string, roles: readonly string[]): Promise<void> {
    if (roles.includes('developer') || roles.includes('space_owner')) return;
    const ids = await this.store.trialSessions(tenantId, { memberId, spaceId });
    if (ids.length > 0) await this.closer?.closeSessions(tenantId, ids, 'trial-author-lost');
  }

  /**
   * Every 60 s (and once before the server accepts requests): sessions of presets retired with endSessions, and trial
   * sessions whose author lost the role — per tenant, under RLS (the cross-tenant function returns tenant ids only).
   * Every 10 minutes also removes unused preset directories.
   */
  async sweep(): Promise<{ closed: number; removedDirs: number }> {
    let closed = 0;
    let removedDirs = 0;
    const cleanup = this.cleaner !== undefined && this.clock.now().getTime() - this.lastCleanup >= 10 * 60_000;
    for (const tenantId of await this.store.sweepTenants()) {
      try {
        const retired = await this.store.sessionsOfRetiredPresets(tenantId);
        if (retired.length > 0) closed += (await this.closer?.closeSessions(tenantId, retired, 'preset-retired')) ?? 0;
        const lost = await this.store.trialSessionsAuthorLost(tenantId);
        if (lost.length > 0) closed += (await this.closer?.closeSessions(tenantId, lost, 'trial-author-lost')) ?? 0;
        const orphaned = await this.store.trialSessionsWithoutDraft(tenantId);
        if (orphaned.length > 0) closed += (await this.closer?.closeSessions(tenantId, orphaned, 'draft-deleted')) ?? 0;
        if (cleanup) {
          for (const s of await this.store.presetDirsInUse(tenantId)) removedDirs += await this.cleaner!.cleanupPresetDirs(tenantId, s.spaceId, new Set(s.inUse), this.clock.now().getTime());
        }
      } catch (error) {
        this.log({ level: 'alert', event: 'preset.retire-sweep-failed', tenantId, error: String(error).slice(0, 200) });
      }
    }
    if (cleanup) this.lastCleanup = this.clock.now().getTime();
    return { closed, removedDirs };
  }

  startSweeper(intervalMs = 60_000): void {
    this.sweeper ??= setInterval(() => {
      this.sweep().catch((error: unknown) => this.log({ level: 'alert', event: 'preset.retire-sweep-failed', error: String(error).slice(0, 200) }));
    }, intervalMs);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }
}
