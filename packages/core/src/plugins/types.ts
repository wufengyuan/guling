// Spec 038: connector plugin records and storage / runner ports (no service dependencies, no import cycles).

/** A tool as `tools/list` returns it (untrusted). */
export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  _meta?: { guling?: unknown };
}

/** `{ format: 1, name, files: { "src/…ts": "<text>" } }` (spec 038 "术语"). Nothing else: no entry, skills or mounts. */
export interface PluginBundle {
  format: 1;
  name: string;
  files: Record<string, string>;
}

/** Same shape as the API's `PluginProblem` / `PluginAdvisory` (`code`, `file`, `line`, `message`). */
export interface BundleIssue {
  /** Stable code (`import`, `bidi-char`, `data-block`, …). */
  code: string;
  file?: string;
  line?: number;
  /** For the developer (Chinese). Never contains file content beyond an import specifier. */
  message: string;
}

export type PluginStatus = 'active' | 'suspended' | 'retired';
export type PluginDraftState = 'editing' | 'submitted';
export type PluginCheckStatus = 'unchecked' | 'checking' | 'passed' | 'failed';
export type RunnerClass = 'trial' | 'production';
export type AssignmentStatus = 'loading' | 'ready' | 'restarted' | 'evicting';

/** A problem found by a check (fixed code, Chinese message; never plugin output). */
export interface PluginProblem {
  code: string;
  tool?: string;
  message: string;
}

/** One tool of a plugin manifest as listed by the runner (MCP shape with `_meta.guling`). */
export type PluginManifestTool = ListedTool;

export interface PluginRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  name: string;
  title: string;
  description: string;
  authorId: string | null;
  status: PluginStatus;
  currentVersionId: string | null;
  suspendedReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  /** Joined: the current version's number and approval time. */
  currentVersion: { id: string; version: number; approvedAt: Date } | null;
}

export interface PluginDraftRecord {
  id: string;
  tenantId: string;
  pluginId: string;
  authorId: string;
  bundle: PluginBundle | null;
  bundleHash: string | null;
  state: PluginDraftState;
  checkStatus: PluginCheckStatus;
  checkedBundleHash: string | null;
  checkManifest: PluginManifestTool[] | null;
  checkManifestHash: string | null;
  checkProblems: PluginProblem[];
  checkAdvisories: BundleIssue[];
  checkedAt: Date | null;
  submittedAt: Date | null;
  syntheticOnly: boolean;
  reviewNote: string | null;
  updatedAt: Date;
}

export interface PluginVersionRecord {
  id: string;
  tenantId: string;
  pluginId: string;
  version: number;
  bundle: PluginBundle;
  bundleHash: string;
  manifest: PluginManifestTool[];
  manifestHash: string;
  authorId: string | null;
  approvedBy: string | null;
  fallback: boolean;
  approvedAt: Date;
}

export interface AssignmentRecord {
  runnerId: string;
  tenantId: string;
  class: RunnerClass;
  pluginId: string;
  draftId: string | null;
  versionId: string | null;
  authorId: string | null;
  bundleHash: string;
  runnerInstance: string | null;
  status: AssignmentStatus;
  reloads: number;
  reloadWindowStart: Date | null;
  assignedAt: Date;
  lastUsedAt: Date;
}

export interface CheckResult {
  status: 'passed' | 'failed';
  bundleHash: string;
  manifest: PluginManifestTool[];
  manifestHash: string | null;
  problems: PluginProblem[];
  advisories: BundleIssue[];
}

/** Storage port (RLS: every call is tenant-scoped). Calls inside `Transactor.inTenant` join its transaction. */
export interface PluginStore {
  listPlugins(tenantId: string, spaceId: string): Promise<PluginRecord[]>;
  getPlugin(tenantId: string, pluginId: string): Promise<PluginRecord | undefined>;
  lockPlugin(tenantId: string, pluginId: string): Promise<PluginRecord | undefined>;
  countPlugins(tenantId: string, spaceId: string): Promise<number>;
  /** Inserts the plugin and its empty draft; false when the name is taken in the tenant. */
  insertPlugin(p: { id: string; tenantId: string; spaceId: string; name: string; title: string; description: string; authorId: string; draftId: string }): Promise<boolean>;
  deletePlugin(tenantId: string, pluginId: string): Promise<void>;
  setPluginStatus(tenantId: string, pluginId: string, status: PluginStatus, suspendedReason: string | null): Promise<void>;
  setCurrentVersion(tenantId: string, pluginId: string, versionId: string): Promise<void>;
  getDraft(tenantId: string, pluginId: string): Promise<PluginDraftRecord | undefined>;
  lockDraft(tenantId: string, pluginId: string): Promise<PluginDraftRecord | undefined>;
  getDraftById(tenantId: string, draftId: string): Promise<PluginDraftRecord | undefined>;
  /** `for share` (session activation re-check). */
  draftForShare(tenantId: string, draftId: string): Promise<{ bundleHash: string | null; state: PluginDraftState } | undefined>;
  putBundle(tenantId: string, draftId: string, bundle: PluginBundle, bundleHash: string): Promise<PluginDraftRecord>;
  setChecking(tenantId: string, draftId: string): Promise<void>;
  writeCheck(tenantId: string, draftId: string, r: CheckResult): Promise<PluginDraftRecord>;
  setDraftState(tenantId: string, draftId: string, s: { state: PluginDraftState; submittedAt?: Date | null; syntheticOnly?: boolean; reviewNote?: string | null }): Promise<PluginDraftRecord>;
  /** Submitted drafts of plugins in the space. */
  submittedDrafts(tenantId: string, spaceId: string): Promise<PluginDraftRecord[]>;
  listVersions(tenantId: string, pluginId: string): Promise<PluginVersionRecord[]>;
  getVersion(tenantId: string, versionId: string): Promise<PluginVersionRecord | undefined>;
  maxVersion(tenantId: string, pluginId: string): Promise<number>;
  insertVersion(v: Omit<PluginVersionRecord, 'approvedAt'>): Promise<PluginVersionRecord>;
  /** Active members holding space_owner through space_members. */
  activeOwners(tenantId: string, spaceId: string): Promise<string[]>;
  /** Live trial sessions binding one of the plugin's drafts (or any plugin draft of the member). */
  trialSessions(tenantId: string, filter: { pluginId?: string; memberId?: string; draftId?: string }): Promise<string[]>;
  /** Live plugin-trial sessions whose author no longer holds developer / space_owner through space_members. */
  trialSessionsAuthorLost(tenantId: string): Promise<string[]>;
}

/** Runner assignments (RLS); a claim is atomic across tenants (definer function with an advisory lock). */
export interface AssignmentStore {
  claim(tenantId: string, cls: RunnerClass, candidates: readonly string[], a: { pluginId: string; draftId: string | null; versionId: string | null; authorId: string | null; bundleHash: string }): Promise<string | undefined>;
  list(tenantId: string): Promise<AssignmentRecord[]>;
  get(tenantId: string, runnerId: string): Promise<AssignmentRecord | undefined>;
  update(tenantId: string, runnerId: string, u: { status?: AssignmentStatus; runnerInstance?: string | null; reloads?: number; reloadWindowStart?: Date | null; touch?: boolean }): Promise<void>;
  delete(tenantId: string, runnerId: string): Promise<void>;
  /** Tenants with assignments or active published plugins (background loops; ids only). */
  sweepTenants(): Promise<string[]>;
  /** Active plugins with a current version (production reconcile). */
  publishedPlugins(tenantId: string): Promise<{ pluginId: string; versionId: string; bundleHash: string; manifestHash: string }[]>;
  /** Live sessions binding the runner (idle recycle). */
  sessionsUsing(tenantId: string, runnerId: string): Promise<number>;
}

/** Runner `/state` (spec 038 plugin-runner.yaml). Diagnostics only except `sandbox`, `class` and `loaded`. */
export interface RunnerState {
  runnerId: string;
  class: RunnerClass;
  bootNonce: string;
  sandbox: 'gvisor' | 'unavailable' | 'pending';
  userns: string;
  tenantId: string | null;
  loaded: { pluginId: string; bundleHash: string } | null;
  /** strict, or supervised (container limits guarded only by the supervisor; development form only, review M2). */
  rootLimits?: 'strict' | 'supervised';
  /** strict, or shape (control key checked for shape only; compose development form, independent review M2). */
  keyCheck?: 'strict' | 'shape';
}

export interface RunnerLoadRequest {
  tenantId: string;
  pluginId: string;
  pluginName: string;
  bundle: PluginBundle;
  bundleHash: string;
}

/** The runner control API (per-runner control key). */
export interface RunnerControl {
  state(runnerId: string): Promise<RunnerState>;
  /** Throws {@link RunnerLoadError} when the runner refuses or the plugin fails to load. */
  load(runnerId: string, req: RunnerLoadRequest): Promise<void>;
  recycle(runnerId: string): Promise<void>;
}

export class RunnerLoadError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'RunnerLoadError';
    this.code = code;
  }
}

/** The data plane's plugin catalog control (data-plane-internal.yaml). */
export interface PluginCatalogControl {
  refresh(runnerId: string): Promise<{ collected: boolean; manifest: PluginManifestTool[]; manifestHash: string | null; problems: PluginProblem[] }>;
  evict(runnerId: string): Promise<void>;
}

export interface RunnerConfig {
  id: string;
  class: RunnerClass;
}

/** What a trial session binds (sessions.plugin_drafts entry). */
export interface PluginDraftBinding {
  pluginId: string;
  draftId: string;
  name: string;
  bundleHash: string;
  runnerId: string;
}

/** The session layer's view of plugins (attached after construction, no cycle). */
export interface PluginSessionResolver {
  /** Author-only: the drafts' runners, loaded and checked (spec 038 design 6). */
  resolveTrial(p: import('../authz.ts').Principal, spaceId: string, pluginIds: readonly string[]): Promise<PluginDraftBinding[]>;
  /** Inside the activation transaction: `for share` re-check that each draft still has the bound hash. */
  assertDraftsForShare(tenantId: string, bindings: readonly PluginDraftBinding[]): Promise<void>;
}
