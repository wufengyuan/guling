// Spec 038 design 4, 6, 7 (ADR-0043): connector plugins — space drafts (author only), checks on a trial runner,
// submission, review by a non-author space owner (tenant admin fallback, never the author), immutable versions,
// retire / resume, the serving state and trial-session binding. Drafts belong to their author: anyone else gets the
// same 404 as a missing plugin.
import { randomUUID } from 'node:crypto';
import { INTL, type CryptoSuite, type HashFn } from '@guling/crypto';
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { authorize, can, holdsPresetAuthor, type Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';
import type { TenancyService } from '../tenancy.ts';
import type { RunnerPool } from './runner-pool.ts';
import { bundleAdvisories, bundleHash, manifestHash as manifestHashOf, pluginBundleProblems, PLUGIN_NAME, type PluginBundle } from './rules.ts';
import type { CheckResult, PluginDraftBinding, PluginDraftRecord, PluginRecord, PluginSessionResolver, PluginStore, PluginVersionRecord } from './types.ts';

export const MAX_PLUGINS_PER_SPACE = 20;
export const MAX_TRIAL_PLUGINS = 3;

export type ServingState = 'online' | 'pending-capacity' | 'suspended' | 'retired' | 'unpublished' | 'unavailable';
export interface Serving {
  state: ServingState;
  reason: 'production-class-disabled' | 'no-free-runner' | 'reload-limit' | 'plugins-unavailable' | null;
}

export interface PluginView extends PluginRecord {
  serving: Serving;
  mine: boolean;
  draftState?: 'editing' | 'submitted';
}

export interface ReviewView {
  pluginId: string;
  draftId: string;
  spaceId: string;
  name: string;
  title: string;
  kind: 'new' | 'update';
  bundleHash: string;
  syntheticOnly: boolean;
  submittedAt: Date;
  fallback: boolean;
  bundle?: PluginBundle;
  draft?: PluginDraftRecord;
  current?: { version: number; bundle: PluginBundle } | null;
}

/** Closes trial sessions (SessionService.closeSessions). */
export interface PluginSessionCloser {
  closeSessions(tenantId: string, ids: readonly string[], reason: 'trial-author-lost' | 'draft-deleted' | 'plugin-retired'): Promise<number>;
}

const notFound = () => new DomainError('not-found', '插件不存在', { publicCode: 'plugin-not-found' });

export class PluginService implements PluginSessionResolver {
  private readonly store: PluginStore;
  private readonly runners: RunnerPool;
  private readonly tenancy: Pick<TenancyService, 'assertCanEnterSpace'>;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly log: (e: Record<string, unknown>) => void;
  /** Whether production runners are assigned at all (PLUGIN_PRODUCTION_CLASS). */
  private readonly productionClass: 'enabled' | 'disabled';
  private readonly onlineOf: (tenantId: string, pluginId: string, versionId: string) => Promise<boolean>;
  private sessions: PluginSessionCloser | undefined;
  private readonly bundleHashFn: HashFn;

  constructor(deps: {
    store: PluginStore;
    runners: RunnerPool;
    tenancy: Pick<TenancyService, 'assertCanEnterSpace'>;
    audit: AuditSink;
    tx?: Transactor;
    log?: (e: Record<string, unknown>) => void;
    productionClass: 'enabled' | 'disabled';
    /** A ready production assignment holds the current version (serving state). */
    onlineOf?: (tenantId: string, pluginId: string, versionId: string) => Promise<boolean>;
    /** The deployment suite (spec 021 table A A8: source bundle digests); default intl. */
    suite?: CryptoSuite;
  }) {
    this.bundleHashFn = (deps.suite ?? INTL).hash;
    this.store = deps.store;
    this.runners = deps.runners;
    this.tenancy = deps.tenancy;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.log = deps.log ?? (() => undefined);
    this.productionClass = deps.productionClass;
    this.onlineOf = deps.onlineOf ?? (async () => false);
  }

  attach(sessions: PluginSessionCloser): void {
    this.sessions = sessions;
  }

  // ── visibility ────────────────────────────────────────────────

  /** Readers of published plugins: author role holders, the space owner, tenant admins, auditors (metadata). */
  private canView(p: Principal, spaceId: string): boolean {
    return can(p, 'plugin.view', { spaceId });
  }

  /**
   * Reads of published plugins: tenant admins and auditors read across the tenant's spaces (design 7 table) without
   * entering them; everyone else must be able to enter the space.
   */
  private async enterForRead(p: Principal, spaceId: string): Promise<void> {
    if (p.tenantRoles.includes('tenant_admin') || p.tenantRoles.includes('auditor')) return;
    await this.tenancy.assertCanEnterSpace(p, spaceId);
  }

  private async plugin(p: Principal, spaceId: string, pluginId: string): Promise<PluginRecord> {
    const plugin = await this.store.getPlugin(p.tenantId, pluginId);
    if (plugin === undefined || plugin.spaceId !== spaceId) throw notFound();
    return plugin;
  }

  /** The author's own plugin (author role re-checked) or 404. */
  private async ownPlugin(p: Principal, spaceId: string, pluginId: string): Promise<PluginRecord> {
    const plugin = await this.plugin(p, spaceId, pluginId);
    if (plugin.authorId !== p.memberId || !holdsPresetAuthor(p, spaceId)) throw notFound();
    return plugin;
  }

  private async serving(plugin: PluginRecord): Promise<Serving> {
    if (plugin.status === 'retired') return { state: 'retired', reason: null };
    if (plugin.status === 'suspended') return { state: 'suspended', reason: 'reload-limit' };
    if (plugin.currentVersionId === null) return { state: 'unpublished', reason: null };
    if (this.productionClass !== 'enabled') return { state: 'pending-capacity', reason: 'production-class-disabled' };
    const avail = await this.runners.availability('production');
    if (!avail.ok) return { state: 'unavailable', reason: 'plugins-unavailable' };
    return (await this.onlineOf(plugin.tenantId, plugin.id, plugin.currentVersionId)) ? { state: 'online', reason: null } : { state: 'pending-capacity', reason: 'no-free-runner' };
  }

  private async view(p: Principal, plugin: PluginRecord): Promise<PluginView> {
    const mine = plugin.authorId === p.memberId;
    const draft = mine ? await this.store.getDraft(p.tenantId, plugin.id) : undefined;
    return { ...plugin, serving: await this.serving(plugin), mine, ...(draft !== undefined ? { draftState: draft.state } : {}) };
  }

  async listPlugins(p: Principal, spaceId: string): Promise<PluginView[]> {
    await this.enterForRead(p, spaceId);
    const all = await this.store.listPlugins(p.tenantId, spaceId);
    const viewer = this.canView(p, spaceId);
    const visible = all.filter((x) => (x.authorId === p.memberId && holdsPresetAuthor(p, spaceId)) || (viewer && x.currentVersionId !== null));
    return Promise.all(visible.map((x) => this.view(p, x)));
  }

  async getPlugin(p: Principal, spaceId: string, pluginId: string): Promise<PluginView> {
    await this.enterForRead(p, spaceId);
    const plugin = await this.plugin(p, spaceId, pluginId);
    const mine = plugin.authorId === p.memberId && holdsPresetAuthor(p, spaceId);
    if (!mine && !(this.canView(p, spaceId) && plugin.currentVersionId !== null)) throw notFound();
    return this.view(p, plugin);
  }

  // ── authoring ─────────────────────────────────────────────────

  async createPlugin(p: Principal, spaceId: string, input: { name: string; title: string; description?: string }): Promise<PluginView> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    authorize(p, 'plugin.author', { spaceId });
    if (!PLUGIN_NAME.test(input.name)) throw new DomainError('invalid', '插件名称须为 p- 加小写字母、数字或连字符（3–30 个字符）', { publicCode: 'plugin-name-invalid' });
    const title = input.title.trim();
    if (title.length === 0 || title.length > 40 || (input.description ?? '').length > 200) throw new DomainError('invalid', '标题或描述不正确');
    const id = randomUUID();
    await this.tx.inTenant(p.tenantId, async () => {
      if ((await this.store.countPlugins(p.tenantId, spaceId)) >= MAX_PLUGINS_PER_SPACE) throw new DomainError('conflict', `每个空间最多 ${MAX_PLUGINS_PER_SPACE} 个插件`, { publicCode: 'plugin-limit' });
      const ok = await this.store.insertPlugin({ id, tenantId: p.tenantId, spaceId, name: input.name, title, description: input.description ?? '', authorId: p.memberId, draftId: randomUUID() });
      if (!ok) throw new DomainError('conflict', '插件名称已被占用', { publicCode: 'plugin-name-taken' });
      await this.audit.record({ type: 'plugin.created', tenantId: p.tenantId, actor: p.memberId, target: id, after: { pluginId: id, spaceId, name: input.name } });
    });
    return this.getPlugin(p, spaceId, id);
  }

  /** Only a never-published plugin, by its author. */
  async deletePlugin(p: Principal, spaceId: string, pluginId: string): Promise<void> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    const plugin = await this.ownPlugin(p, spaceId, pluginId);
    if (plugin.currentVersionId !== null) throw new DomainError('conflict', '已发布过的插件不能删除，请停用', { publicCode: 'plugin-published' });
    // Independent review I4: the trial sessions and runner assignments go first (the assignment references the plugin);
    // a runner whose recycle is not confirmed keeps its assignment and the delete is refused (503), never forced.
    await this.closeTrialSessions(p.tenantId, { pluginId }, 'draft-deleted');
    await this.runners.recycleMatching(p.tenantId, (a) => a.pluginId === pluginId, 'draft-deleted');
    if (await this.runners.holds(p.tenantId, pluginId)) throw new DomainError('unavailable', '插件运行容器暂不可用，请稍后再删除', { publicCode: 'plugin-runner-unavailable' });
    await this.tx.inTenant(p.tenantId, async () => {
      const locked = await this.store.lockPlugin(p.tenantId, pluginId);
      if (locked === undefined) throw notFound();
      if (locked.currentVersionId !== null) throw new DomainError('conflict', '已发布过的插件不能删除，请停用', { publicCode: 'plugin-published' });
      await this.store.deletePlugin(p.tenantId, pluginId);
      await this.audit.record({ type: 'plugin.deleted', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId } });
    });
  }

  async getDraft(p: Principal, spaceId: string, pluginId: string): Promise<PluginDraftRecord> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    await this.ownPlugin(p, spaceId, pluginId);
    const d = await this.store.getDraft(p.tenantId, pluginId);
    if (d === undefined || d.authorId !== p.memberId) throw notFound();
    return d;
  }

  async putDraft(p: Principal, spaceId: string, pluginId: string, bundle: unknown): Promise<PluginDraftRecord> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    const plugin = await this.ownPlugin(p, spaceId, pluginId);
    if (plugin.status === 'retired') throw new DomainError('conflict', '插件已停用', { publicCode: 'plugin-retired' });
    const problems = pluginBundleProblems(bundle, plugin.name);
    if (problems.length > 0) {
      throw new DomainError('invalid', '源码包不符合插件规则', { publicCode: 'plugin-bundle-invalid', details: problems.slice(0, 20).map((x) => `${x.code}${x.file !== undefined ? ` ${x.file}${x.line !== undefined ? `:${x.line}` : ''}` : ''}`) });
    }
    const b = bundle as PluginBundle;
    const hash = bundleHash(b, this.bundleHashFn);
    const d = await this.tx.inTenant(p.tenantId, async () => {
      const draft = await this.store.lockDraft(p.tenantId, pluginId);
      if (draft === undefined || draft.authorId !== p.memberId) throw notFound();
      if (draft.state !== 'editing') throw new DomainError('conflict', '草稿已提交审核，请先撤回', { publicCode: 'plugin-draft-locked' });
      const updated = await this.store.putBundle(p.tenantId, draft.id, b, hash);
      const bytes = Object.values(b.files).reduce((n, t) => n + Buffer.byteLength(t, 'utf8'), 0);
      await this.audit.record({ type: 'plugin.draft-uploaded', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId, bundleHash: hash, files: Object.keys(b.files).length, bytes } });
      return updated;
    });
    // A new bundle invalidates the old trial runner and the sessions bound to the old hash.
    await this.runners.recycleMatching(p.tenantId, (a) => a.pluginId === pluginId && a.class === 'trial' && a.bundleHash !== hash, 'draft-changed');
    return d;
  }

  /** Loads the draft on a trial runner and records the manifest and problems (same transaction as the audit). */
  async checkDraft(p: Principal, spaceId: string, pluginId: string): Promise<PluginDraftRecord> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    const plugin = await this.ownPlugin(p, spaceId, pluginId);
    if (plugin.status === 'retired') throw new DomainError('conflict', '插件已停用', { publicCode: 'plugin-retired' });
    const draft = await this.getDraft(p, spaceId, pluginId);
    if (draft.bundle === null || draft.bundleHash === null) throw new DomainError('conflict', '请先上传源码包', { publicCode: 'plugin-check-required' });
    if (draft.state !== 'editing') throw new DomainError('conflict', '草稿已提交审核，请先撤回', { publicCode: 'plugin-draft-locked' });
    const hash = draft.bundleHash;
    await this.store.setChecking(p.tenantId, draft.id);
    let result: CheckResult;
    try {
      const out = await this.runners.ensureTrial({ tenantId: p.tenantId, authorId: p.memberId, pluginId, draftId: draft.id, bundleHash: hash });
      const problems = out.problems;
      if (out.manifest.length === 0 && problems.length === 0) problems.push({ code: 'no-tools', message: '插件没有可收录的工具' });
      result = { status: problems.length === 0 ? 'passed' : 'failed', bundleHash: hash, manifest: out.manifest, manifestHash: problems.length === 0 ? (out.manifestHash ?? manifestHashOf(out.manifest, this.bundleHashFn)) : out.manifestHash, problems, advisories: bundleAdvisories(draft.bundle) };
    } catch (error) {
      await this.store.writeCheck(p.tenantId, draft.id, { status: 'failed', bundleHash: hash, manifest: [], manifestHash: null, problems: [], advisories: [] }).catch(() => undefined);
      throw error;
    }
    const saved = await this.tx.inTenant(p.tenantId, async () => {
      const locked = await this.store.lockDraft(p.tenantId, pluginId);
      // The bundle changed while checking: the result belongs to an old hash and is discarded.
      if (locked === undefined || locked.bundleHash !== hash) throw new DomainError('conflict', '源码包已变化，请重新检查', { publicCode: 'plugin-hash-mismatch' });
      const updated = await this.store.writeCheck(p.tenantId, draft.id, result);
      await this.audit.record({ type: 'plugin.checked', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId, bundleHash: hash, status: result.status, problems: result.problems.length, manifestHash: result.manifestHash } });
      return updated;
    });
    // A failed check frees the runner; a passed one is kept for the trial that usually follows (same author, same hash).
    if (result.status === 'failed') await this.runners.recycleMatching(p.tenantId, (a) => a.pluginId === pluginId && a.class === 'trial', 'check-failed');
    return saved;
  }

  async submit(p: Principal, spaceId: string, pluginId: string, input: { bundleHash: string; syntheticOnly: boolean }): Promise<PluginDraftRecord> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    const plugin = await this.ownPlugin(p, spaceId, pluginId);
    if (plugin.status === 'retired') throw new DomainError('conflict', '插件已停用', { publicCode: 'plugin-retired' });
    if (input.syntheticOnly !== true) throw new DomainError('invalid', '提交前须声明源码包只含合成或参考数据');
    return this.tx.inTenant(p.tenantId, async () => {
      const d = await this.store.lockDraft(p.tenantId, pluginId);
      if (d === undefined || d.authorId !== p.memberId) throw notFound();
      if (d.state !== 'editing') throw new DomainError('conflict', '草稿已提交审核', { publicCode: 'plugin-draft-locked' });
      if (d.bundleHash !== input.bundleHash) throw new DomainError('conflict', '源码包已变化，请刷新后再提交', { publicCode: 'plugin-hash-mismatch' });
      if (d.checkStatus !== 'passed' || d.checkedBundleHash !== d.bundleHash) throw new DomainError('conflict', '请先通过检查', { publicCode: 'plugin-check-required' });
      const updated = await this.store.setDraftState(p.tenantId, d.id, { state: 'submitted', submittedAt: new Date(), syntheticOnly: true, reviewNote: null });
      await this.audit.record({ type: 'plugin.submitted', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId, bundleHash: d.bundleHash, syntheticOnly: true } });
      return updated;
    });
  }

  async withdraw(p: Principal, spaceId: string, pluginId: string): Promise<PluginDraftRecord> {
    await this.tenancy.assertCanEnterSpace(p, spaceId);
    await this.ownPlugin(p, spaceId, pluginId);
    return this.tx.inTenant(p.tenantId, async () => {
      const d = await this.store.lockDraft(p.tenantId, pluginId);
      if (d === undefined || d.authorId !== p.memberId) throw notFound();
      if (d.state !== 'submitted') throw new DomainError('conflict', '草稿未在审核中', { publicCode: 'plugin-draft-locked' });
      const updated = await this.store.setDraftState(p.tenantId, d.id, { state: 'editing', submittedAt: null });
      await this.audit.record({ type: 'plugin.withdrawn', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId, bundleHash: d.bundleHash } });
      return updated;
    });
  }

  // ── review ────────────────────────────────────────────────────

  /**
   * The reviewer of a submitted draft: a regular space_owner who is not the author; when the space has no active
   * owner other than the author, a tenant admin (fallback) who is not the author. Undefined = not a reviewer.
   */
  private async reviewerKind(p: Principal, spaceId: string, authorId: string): Promise<'owner' | 'fallback' | undefined> {
    if (p.memberId === authorId) return undefined;
    if (can(p, 'plugin.review', { spaceId })) return 'owner';
    if (p.tenantRoles.includes('tenant_admin')) {
      const owners = (await this.store.activeOwners(p.tenantId, spaceId)).filter((o) => o !== authorId);
      if (owners.length === 0) return 'fallback';
    }
    return undefined;
  }

  async listReviews(p: Principal, spaceId: string): Promise<ReviewView[]> {
    if (!p.tenantRoles.includes('tenant_admin')) await this.tenancy.assertCanEnterSpace(p, spaceId);
    if (!can(p, 'plugin.review', { spaceId }) && !p.tenantRoles.includes('tenant_admin')) throw notFound();
    const out: ReviewView[] = [];
    for (const d of await this.store.submittedDrafts(p.tenantId, spaceId)) {
      const kind = await this.reviewerKind(p, spaceId, d.authorId);
      if (kind === undefined) continue;
      const plugin = await this.store.getPlugin(p.tenantId, d.pluginId);
      if (plugin === undefined) continue;
      out.push(this.reviewOf(plugin, d, kind === 'fallback'));
    }
    return out;
  }

  private reviewOf(plugin: PluginRecord, d: PluginDraftRecord, fallback: boolean): ReviewView {
    return { pluginId: plugin.id, draftId: d.id, spaceId: plugin.spaceId, name: plugin.name, title: plugin.title, kind: plugin.currentVersionId === null ? 'new' : 'update', bundleHash: d.bundleHash!, syntheticOnly: d.syntheticOnly, submittedAt: d.submittedAt!, fallback };
  }

  private async reviewable(p: Principal, spaceId: string, pluginId: string): Promise<{ plugin: PluginRecord; draft: PluginDraftRecord; fallback: boolean }> {
    const plugin = await this.store.getPlugin(p.tenantId, pluginId);
    if (plugin === undefined || plugin.spaceId !== spaceId) throw notFound();
    const draft = await this.store.getDraft(p.tenantId, pluginId);
    if (draft === undefined || draft.state !== 'submitted') throw notFound();
    const kind = await this.reviewerKind(p, spaceId, draft.authorId);
    if (kind === undefined) throw notFound();
    return { plugin, draft, fallback: kind === 'fallback' };
  }

  async getReview(p: Principal, spaceId: string, pluginId: string): Promise<ReviewView> {
    const { plugin, draft, fallback } = await this.reviewable(p, spaceId, pluginId);
    const current = plugin.currentVersionId === null ? null : await this.store.getVersion(p.tenantId, plugin.currentVersionId);
    return { ...this.reviewOf(plugin, draft, fallback), bundle: draft.bundle!, draft, current: current === undefined || current === null ? null : { version: current.version, bundle: current.bundle } };
  }

  /** Design 7 approval transaction: locks, re-checks, the version row (hash recomputed), the pointer, the audit. */
  async approve(p: Principal, spaceId: string, pluginId: string, requestHash: string): Promise<PluginVersionRecord> {
    const { fallback } = await this.reviewable(p, spaceId, pluginId);
    const version = await this.tx.inTenant(p.tenantId, async () => {
      const draft = await this.store.lockDraft(p.tenantId, pluginId);
      const plugin = await this.store.lockPlugin(p.tenantId, pluginId);
      if (draft === undefined || plugin === undefined) throw notFound();
      if (plugin.status === 'retired') throw new DomainError('conflict', '插件已停用', { publicCode: 'plugin-retired' });
      if (draft.state !== 'submitted') throw new DomainError('conflict', '草稿不在审核中', { publicCode: 'plugin-draft-locked' });
      if (draft.authorId === p.memberId) throw notFound();
      if (draft.bundleHash !== requestHash || draft.checkedBundleHash !== requestHash || draft.bundle === null) throw new DomainError('conflict', '源码包已变化，请重新审阅', { publicCode: 'plugin-hash-mismatch' });
      if (draft.checkStatus !== 'passed' || draft.checkManifest === null || draft.checkManifestHash === null) throw new DomainError('conflict', '检查未通过', { publicCode: 'plugin-check-required' });
      // Recompute from the stored bundle: the version holds exactly what was reviewed.
      if (bundleHash(draft.bundle, this.bundleHashFn) !== requestHash) {
        this.log({ level: 'alert', event: 'plugin.hash-recompute-mismatch', tenantId: p.tenantId, pluginId });
        throw new DomainError('conflict', '源码包杂凑不一致', { publicCode: 'plugin-hash-mismatch' });
      }
      const next = (await this.store.maxVersion(p.tenantId, pluginId)) + 1;
      const v = await this.store.insertVersion({ id: randomUUID(), tenantId: p.tenantId, pluginId, version: next, bundle: draft.bundle, bundleHash: requestHash, manifest: draft.checkManifest, manifestHash: draft.checkManifestHash, authorId: draft.authorId, approvedBy: p.memberId, fallback });
      if (bundleHash(v.bundle, this.bundleHashFn) !== requestHash) throw new DomainError('conflict', '源码包杂凑不一致', { publicCode: 'plugin-hash-mismatch' });
      await this.store.setCurrentVersion(p.tenantId, pluginId, v.id);
      await this.store.setDraftState(p.tenantId, draft.id, { state: 'editing', submittedAt: null, reviewNote: null });
      await this.audit.record({ type: 'plugin.approved', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId, versionId: v.id, version: next, bundleHash: requestHash, manifestHash: v.manifestHash, ...(fallback ? { fallback: true } : {}) } });
      return v;
    });
    return version;
  }

  async reject(p: Principal, spaceId: string, pluginId: string, note: string): Promise<void> {
    await this.reviewable(p, spaceId, pluginId);
    const text = note.trim();
    if (text.length === 0 || text.length > 500) throw new DomainError('invalid', '退回意见须为 1–500 个字符');
    await this.tx.inTenant(p.tenantId, async () => {
      const d = await this.store.lockDraft(p.tenantId, pluginId);
      if (d === undefined || d.state !== 'submitted' || d.authorId === p.memberId) throw notFound();
      await this.store.setDraftState(p.tenantId, d.id, { state: 'editing', submittedAt: null, reviewNote: text });
      await this.audit.record({ type: 'plugin.rejected', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId, bundleHash: d.bundleHash, noteLength: text.length } });
    });
  }

  // ── versions and operations ───────────────────────────────────

  async listVersions(p: Principal, spaceId: string, pluginId: string): Promise<PluginVersionRecord[]> {
    await this.getPlugin(p, spaceId, pluginId);
    return this.store.listVersions(p.tenantId, pluginId);
  }

  /** The source is returned to readers of published versions except auditors (metadata only). */
  async getVersion(p: Principal, spaceId: string, pluginId: string, versionId: string): Promise<{ version: PluginVersionRecord; withBundle: boolean }> {
    await this.getPlugin(p, spaceId, pluginId);
    const v = await this.store.getVersion(p.tenantId, versionId);
    if (v === undefined || v.pluginId !== pluginId) throw notFound();
    const auditorOnly = p.tenantRoles.includes('auditor') && !holdsPresetAuthor(p, spaceId) && !p.tenantRoles.includes('tenant_admin') && !can(p, 'plugin.operate', { spaceId });
    return { version: v, withBundle: !auditorOnly };
  }

  /** Retire: revokes access (ADR-0016 exception: always effective; the audit is a savepoint, failure alerts). */
  async retire(p: Principal, spaceId: string, pluginId: string): Promise<PluginView> {
    await this.operable(p, spaceId, pluginId);
    await this.store.setPluginStatus(p.tenantId, pluginId, 'retired', null);
    await this.auditOrAlert({ type: 'plugin.retired', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId } });
    await this.closeTrialSessions(p.tenantId, { pluginId }, 'plugin-retired');
    await this.runners.recycleMatching(p.tenantId, (a) => a.pluginId === pluginId, 'retired');
    return this.getPlugin(p, spaceId, pluginId);
  }

  async resume(p: Principal, spaceId: string, pluginId: string): Promise<PluginView> {
    const plugin = await this.operable(p, spaceId, pluginId);
    if (plugin.status === 'active') return this.getPlugin(p, spaceId, pluginId);
    await this.tx.inTenant(p.tenantId, async () => {
      await this.store.setPluginStatus(p.tenantId, pluginId, 'active', null);
      await this.audit.record({ type: 'plugin.resumed', tenantId: p.tenantId, actor: p.memberId, target: pluginId, after: { pluginId, versionId: plugin.currentVersionId } });
    });
    return this.getPlugin(p, spaceId, pluginId);
  }

  private async operable(p: Principal, spaceId: string, pluginId: string): Promise<PluginRecord> {
    const plugin = await this.store.getPlugin(p.tenantId, pluginId);
    if (plugin === undefined || plugin.spaceId !== spaceId || !can(p, 'plugin.operate', { spaceId })) throw notFound();
    return plugin;
  }

  /** Reconcile's reload limit (system actor). */
  async suspend(tenantId: string, pluginId: string, reason: string): Promise<void> {
    await this.store.setPluginStatus(tenantId, pluginId, 'suspended', reason);
    await this.auditOrAlert({ type: 'plugin.suspended', tenantId, actor: 'system', target: pluginId, after: { pluginId, reason } });
  }

  private async auditOrAlert(e: Parameters<AuditSink['record']>[0]): Promise<void> {
    try {
      await this.audit.record(e);
    } catch {
      this.log({ level: 'alert', event: 'audit.write-failed', auditType: e.type, tenantId: e.tenantId });
    }
  }

  // ── trial sessions ────────────────────────────────────────────

  async resolveTrial(p: Principal, spaceId: string, pluginIds: readonly string[]): Promise<PluginDraftBinding[]> {
    if (pluginIds.length === 0 || pluginIds.length > MAX_TRIAL_PLUGINS || new Set(pluginIds).size !== pluginIds.length) throw new DomainError('invalid', `试跑最多绑定 ${MAX_TRIAL_PLUGINS} 个插件`);
    const out: PluginDraftBinding[] = [];
    for (const pluginId of pluginIds) {
      const plugin = await this.ownPlugin(p, spaceId, pluginId);
      if (plugin.status === 'retired') throw new DomainError('conflict', '插件已停用', { publicCode: 'plugin-retired' });
      const d = await this.store.getDraft(p.tenantId, pluginId);
      if (d === undefined || d.authorId !== p.memberId) throw notFound();
      if (d.bundleHash === null || d.checkStatus !== 'passed' || d.checkedBundleHash !== d.bundleHash) throw new DomainError('conflict', '请先通过检查', { publicCode: 'plugin-check-required' });
      const loaded = await this.runners.ensureTrial({ tenantId: p.tenantId, authorId: p.memberId, pluginId, draftId: d.id, bundleHash: d.bundleHash });
      if (loaded.problems.length > 0) throw new DomainError('conflict', '插件加载失败，请重新检查', { publicCode: 'plugin-check-required' });
      out.push({ pluginId, draftId: d.id, name: plugin.name, bundleHash: d.bundleHash, runnerId: loaded.runnerId });
    }
    return out;
  }

  async assertDraftsForShare(tenantId: string, bindings: readonly PluginDraftBinding[]): Promise<void> {
    for (const b of bindings) {
      const d = await this.store.draftForShare(tenantId, b.draftId);
      if (d === undefined || d.bundleHash !== b.bundleHash) throw new DomainError('conflict', '插件草稿已变化，请重新开始试跑', { publicCode: 'plugin-hash-mismatch' });
    }
  }

  private async closeTrialSessions(tenantId: string, filter: { pluginId?: string; memberId?: string }, reason: 'trial-author-lost' | 'draft-deleted' | 'plugin-retired'): Promise<void> {
    if (this.sessions === undefined) return;
    try {
      const ids = await this.store.trialSessions(tenantId, filter);
      if (ids.length > 0) await this.sessions.closeSessions(tenantId, ids, reason);
    } catch (error) {
      this.log({ level: 'alert', event: 'plugin.trial-close-failed', tenantId, error: String(error).slice(0, 200) });
    }
  }

  /** Membership change: an author who lost developer / space_owner loses their trial sessions and runners. */
  async onSpaceRolesChanged(tenantId: string, spaceId: string, memberId: string, roles: readonly string[] | null): Promise<void> {
    if (roles !== null && roles.some((r) => r === 'developer' || r === 'space_owner')) return;
    await this.closeTrialSessions(tenantId, { memberId }, 'trial-author-lost');
    await this.runners.recycleMatching(tenantId, (a) => a.class === 'trial' && a.authorId === memberId, 'author-lost');
    void spaceId;
  }

  /** Sweeper backstop (every 60 s): trial sessions whose author lost the role. */
  async sweepAuthorLost(tenantId: string): Promise<void> {
    if (this.sessions === undefined) return;
    const ids = await this.store.trialSessionsAuthorLost(tenantId);
    if (ids.length > 0) await this.sessions.closeSessions(tenantId, ids, 'trial-author-lost');
  }
}
