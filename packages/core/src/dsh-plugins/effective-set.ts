// Effective plugin set of a personal key (spec 040 design 3.1). 9.2: the fixture plugin set (development and tests only,
// AC20); 9.3 implements the install table behind the same port (`market/installs.ts`; `NoPlugins` removed). A source error is never an empty set (AC13).
import { createHash } from 'node:crypto';
import type { CompositionPolicy, KernelRow, McpServerDef } from '@guling/kernel-port';
import { DomainError } from '../errors.ts';
import type { Purpose } from '../personal-instances.ts';

export interface PluginArchiveRef {
  sha256: string;
  /** Fixture name (9.2) or catalog entry (9.3), for logs only. */
  label: string;
  root: { name: string; version: string };
  executableStatic: boolean;
  hasSkills: boolean;
  skills: { name: string; description: string }[];
  /**
   * Spec 050: `loadable` — statically loadable (an entry field or a JS file; absent counts as not loadable); `bundled` —
   * the package's `bundledDependencies` names (kernel-scope check at every verify).
   */
  packages: { name: string; version: string; integrity: string; hasInstallScript: boolean; loadable?: boolean; bundled?: string[] }[];
  /** Per kernel version and policy: rows the archive adds or changes (reference preparation). */
  referenceRows: Record<string, Partial<Record<CompositionPolicy, KernelRow[]>> & { prepareFails?: boolean }>;
  /** Market versions (spec 041 AC15): the compatible kernel versions; undefined is incompatible except for fixtures. */
  kernelVersions?: string[];
  /** A development fixture (spec 040 AC20); written onto the preparation record as `fixture: true`. */
  fixture?: boolean;
  /** Market origin (spec 041), for `me/plugins` and logs; `installId` of the effective install (spec 044 mount ids). */
  origin?: { source: 'platform' | 'tenant'; entryId: string; versionId: string; scope: 'tenant' | 'space' | 'member'; installId?: string };
  /** Spec 044: MCP definitions per kernel version (static literals; conflict detection for data mounts). */
  mcpServers?: Record<string, McpServerDef[]>;
  /** Spec 044 (data plugins): the normalised declaration's servers and the kernel versions intake admitted. */
  dataServers?: { row: string; serverName: string }[];
  dataAdmittedKernels?: string[];
  /** Spec 044: the normalised declaration (data plugins only; the server's session mounts and sandbox specs use it). */
  dataDeclaration?: unknown;
  /** Entry kind (9.6 adds data plugins; an authoring instance never carries them, spec 043 AC4). Absent: `dsh`. */
  kind?: 'dsh' | 'data';
  /**
   * Spec 043 AC9: an authoring instance's trial item (absent: installed). `draft`: the member's own draft (no reference rows;
   * `draftOwner` is the draft's member); `review`: a pending-review version the member reviews.
   */
  trial?: { origin: 'draft' | 'review'; trialId: string; draftOwner?: string; reviewSource?: 'tenant' | 'platform' };
}

/**
 * Spec 050 design §5: one package of an archive reference from any stored package record (market version, draft, review
 * item, fixture manifest): `loadable` and `bundled` travel along when they are present and well-formed.
 */
export function refPackage(p: { name: string; version: string; integrity: string; hasInstallScript?: unknown; loadable?: unknown; bundled?: unknown }): PluginArchiveRef['packages'][number] {
  const bundled = Array.isArray(p.bundled) && p.bundled.every((b) => typeof b === 'string') ? (p.bundled as string[]) : undefined;
  return { name: p.name, version: p.version, integrity: p.integrity, hasInstallScript: p.hasInstallScript === true, ...(typeof p.loadable === 'boolean' ? { loadable: p.loadable } : {}), ...(bundled === undefined ? {} : { bundled: [...bundled] }) };
}

export interface EffectivePluginSetSource {
  /** Throws `plugin-set-unavailable` when the source cannot be read; never returns an empty set in place of an error. */
  resolve(tenantId: string, memberId: string, spaceId: string, purpose: Purpose): Promise<PluginArchiveRef[]>;
  /**
   * Spec 042 AC6 (security review M6): the member's stored row disables (member-wide). Throws `plugin-set-unavailable`
   * when unreadable — the instance then does not start; never an empty list in place of an error.
   */
  rowDisables(tenantId: string, memberId: string): Promise<{ id: string; packageName: string; rowId: string }[]>;
}

export const pluginSetUnavailable = (cause?: unknown) => new DomainError('unavailable', '插件集暂不可用，请联系管理员', { publicCode: 'plugin-set-unavailable', cause });

export interface FixtureAssignment {
  tenantId: string;
  spaceId?: string;
  memberId?: string;
  purpose?: Purpose;
  fixtures: string[];
}

interface FixtureManifest {
  format: 1;
  fixtures: Record<string, Omit<PluginArchiveRef, 'label'> & { profiles?: string[] }>;
}

/**
 * Development / test plugin set (spec 040 AC20): an assignments file mapping tenants, spaces, members and purposes to
 * fixture names, and the fixture manifest. Every matching assignment contributes (union). The files are read on every
 * resolve; the parse is cached by a hash of their full text. An unreadable or unparsable file, or a fixture missing from the manifest, throws.
 */
export class FixturePluginSet implements EffectivePluginSetSource {
  private cache: { key: string; assignments: FixtureAssignment[]; manifest: FixtureManifest } | undefined;
  private readonly files: { read(path: string): string; mtime(path: string): number };
  private readonly assignmentsPath: string;
  private readonly manifestPath: string;
  constructor(o: { assignmentsPath: string; manifestPath: string; files: { read(path: string): string; mtime(path: string): number } }) {
    this.assignmentsPath = o.assignmentsPath;
    this.manifestPath = o.manifestPath;
    this.files = o.files;
  }

  /** Fixtures have no row disables (development form). */
  async rowDisables(): Promise<{ id: string; packageName: string; rowId: string }[]> {
    return [];
  }

  private load(): { assignments: FixtureAssignment[]; manifest: FixtureManifest } {
    try {
      // The (small) files are read every time and the parse is cached by their content: a modification time can stay
      // equal across quick rewrites on shared file systems (bind mounts with coarse time stamps).
      const assignmentsText = this.files.read(this.assignmentsPath);
      const manifestText = this.files.read(this.manifestPath);
      // Keyed on a hash of the full text of both files (security re-review): no prefix or time stamp stands in for content.
      const key = createHash('sha256').update(assignmentsText).update('\u0000').update(manifestText).digest('hex');
      if (this.cache?.key === key) return this.cache;
      const assignments = JSON.parse(assignmentsText) as FixtureAssignment[];
      const manifest = JSON.parse(manifestText) as FixtureManifest;
      if (!Array.isArray(assignments) || manifest?.format !== 1 || manifest.fixtures === null || typeof manifest.fixtures !== 'object') throw new Error('format');
      for (const a of assignments) {
        if (typeof a?.tenantId !== 'string' || !Array.isArray(a.fixtures)) throw new Error('assignment');
        for (const f of a.fixtures) if (typeof f !== 'string' || manifest.fixtures[f] === undefined) throw new Error(`unknown fixture ${String(f)}`);
      }
      this.cache = { key, assignments, manifest };
      return this.cache;
    } catch (error) {
      throw pluginSetUnavailable(error);
    }
  }

  async resolve(tenantId: string, memberId: string, spaceId: string, purpose: Purpose): Promise<PluginArchiveRef[]> {
    const { assignments, manifest } = this.load();
    const names = new Set<string>();
    for (const a of assignments) {
      if (a.tenantId !== tenantId || (a.spaceId !== undefined && a.spaceId !== spaceId) || (a.memberId !== undefined && a.memberId !== memberId) || (a.purpose !== undefined && a.purpose !== purpose)) continue;
      for (const f of a.fixtures) names.add(f);
    }
    return [...names].toSorted().map((label) => {
      const { profiles: _p, ...ref } = manifest.fixtures[label]!;
      return { ...ref, packages: (ref.packages ?? []).map(refPackage), label, fixture: true };
    }).toSorted((x, y) => x.sha256.localeCompare(y.sha256));
  }
}

/**
 * `ExecutableContentSource` of 9.2 (spec 040 AC13): the effective set is executable when any archive is executable now,
 * or was executable at any composition since the instance's last rebuild (sticky, from the latest successful
 * preparation record). A source error counts as executable (9.1 rule "来源出错按应为真").
 */
export class PluginSetExecutable {
  private readonly source: EffectivePluginSetSource;
  private readonly localTools: (tenantId: string, spaceId: string) => Promise<boolean>;
  private readonly sticky: ((tenantId: string, memberId: string, spaceId: string, purpose: Purpose) => Promise<{ sha256: string; executable: boolean }[]>) | undefined;
  /** `sticky` absent: the caller has the instance's own sticky fact (the data plane reads `executable_since_rebuild`). */
  constructor(o: { source: EffectivePluginSetSource; localTools: (tenantId: string, spaceId: string) => Promise<boolean>; sticky?: PluginSetExecutable['sticky'] }) {
    this.source = o.source;
    this.localTools = o.localTools;
    this.sticky = o.sticky;
  }

  async executable(tenantId: string, memberId: string, spaceId: string, purpose: Purpose): Promise<boolean> {
    try {
      const [set, local, prev] = await Promise.all([this.source.resolve(tenantId, memberId, spaceId, purpose), this.localTools(tenantId, spaceId), this.sticky?.(tenantId, memberId, spaceId, purpose) ?? []]);
      // Security review M1: sticky means "the mounted generation had executable content", whether or not that archive is
      // still in the set (its code may have left traces until the next rebuild).
      return set.some((r) => r.executableStatic || (local && r.hasSkills)) || prev.some((p) => p.executable);
    } catch {
      return true;
    }
  }
}

// ── Spec 043 AC9: the effective plugin set of an authoring instance ─────────────────────────────────────────────────

/** One current trial row of an authoring instance, with its archive (absent when the database cannot provide it). */
export interface AuthoringTrial {
  trialId: string;
  origin: 'draft' | 'review';
  rootName: string;
  sha256: string;
  /** Re-checked in the database at read time: review item still pending and assigned to the member; draft still ready and the member's. */
  admissible: boolean;
  ref?: PluginArchiveRef;
  /** For drafts: the draft's member. */
  draftOwner?: string;
  /** Spec 049: a review item's market (display and audit only; every judgement treats both as review items). */
  reviewSource?: 'tenant' | 'platform';
  /** Spec 049: the platform version of a platform review item (its archive comes from `platform_market_trial_ref`). */
  platformVersionId?: string;
}

export interface AuthoringTrialSource {
  trials(tenantId: string, memberId: string, instanceId: string): Promise<AuthoringTrial[]>;
  /** Protective: removes a trial row that is no longer admissible (the caller audits `authoring.trial-removed`). */
  remove(tenantId: string, memberId: string, trialId: string, reason: string): Promise<void>;
}

export interface AuthoringSetResult {
  set: PluginArchiveRef[];
  /** Installed archives left out of the authoring instance (shown as "创作实例中不可用"). */
  excluded: { sha256: string; name: string; reason: 'build-required' | 'data' | 'reference-missing' }[];
  /** Installed archives replaced by a trial item of the same root package name. */
  overridden: { sha256: string; name: string; byTrial: string }[];
  /** Trial rows removed at this resolve (no longer admissible). */
  removed: { trialId: string; origin: 'draft' | 'review'; sha256: string }[];
}

/**
 * Spec 045 (security review M1): whether an archive has authoring reference rows for a kernel version. Archives without
 * them (intake before the fix, or a kernel version whose dialect has no authoring plan) are left out of authoring
 * instances as `reference-missing`; personal rows are never used in their place.
 */
export function hasAuthoringRows(r: Pick<PluginArchiveRef, 'referenceRows'>, kernelVersion: string): boolean {
  const byVersion = r.referenceRows[kernelVersion];
  return byVersion !== undefined && byVersion.prepareFails !== true && Array.isArray(byVersion.authoring);
}

/**
 * Spec 043 AC9 (design 2.1): the member's installed set in the space minus data plugins and minus any archive needing an
 * approved build (authoring generations never build), plus the instance's current trial rows (a trial item wins over an
 * installed archive of the same root package name). Every resolve re-checks each trial row and removes those no longer
 * admissible. A source error is never an empty set.
 */
export class AuthoringPluginSet {
  private readonly installs: EffectivePluginSetSource;
  private readonly trials: AuthoringTrialSource;
  constructor(o: { installs: EffectivePluginSetSource; trials: AuthoringTrialSource }) {
    this.installs = o.installs;
    this.trials = o.trials;
  }

  rowDisables(tenantId: string, memberId: string): Promise<{ id: string; packageName: string; rowId: string }[]> {
    return this.installs.rowDisables(tenantId, memberId);
  }

  async resolve(tenantId: string, memberId: string, spaceId: string, purpose: Purpose, instanceId: string | undefined, kernelVersion?: string): Promise<AuthoringSetResult> {
    let installed: PluginArchiveRef[];
    let rows: AuthoringTrial[];
    try {
      installed = await this.installs.resolve(tenantId, memberId, spaceId, purpose);
      rows = instanceId === undefined ? [] : await this.trials.trials(tenantId, memberId, instanceId);
    } catch (error) {
      throw error instanceof DomainError ? error : pluginSetUnavailable(error);
    }
    const excluded: AuthoringSetResult['excluded'] = [];
    const base = installed.filter((r) => {
      if (r.kind === 'data') {
        excluded.push({ sha256: r.sha256, name: r.root.name, reason: 'data' });
        return false;
      }
      if (r.packages.some((p) => p.hasInstallScript)) {
        excluded.push({ sha256: r.sha256, name: r.root.name, reason: 'build-required' });
        return false;
      }
      if (kernelVersion !== undefined && !hasAuthoringRows(r, kernelVersion)) {
        excluded.push({ sha256: r.sha256, name: r.root.name, reason: 'reference-missing' });
        return false;
      }
      return true;
    });
    const removed: AuthoringSetResult['removed'] = [];
    const trialRefs: PluginArchiveRef[] = [];
    for (const t of rows) {
      const ownDraft = t.origin !== 'draft' || t.draftOwner === memberId;
      // Security review L1: a data plugin's version is never a trial item (the definer also requires a `dsh` entry).
      const dataRef = t.ref?.kind === 'data';
      // Spec 045 (security review M1): a review item without authoring reference rows for this kernel version is refused
      // like one needing a build (never compared against personal rows).
      const noRows = t.origin === 'review' && t.ref !== undefined && kernelVersion !== undefined && !hasAuthoringRows(t.ref, kernelVersion);
      if (!t.admissible || t.ref === undefined || !ownDraft || dataRef || t.ref.packages.some((p) => p.hasInstallScript) || noRows) {
        await this.trials.remove(tenantId, memberId, t.trialId, !t.admissible || !ownDraft || dataRef ? 'not-admissible' : 'unavailable');
        removed.push({ trialId: t.trialId, origin: t.origin, sha256: t.sha256 });
        continue;
      }
      trialRefs.push({ ...t.ref, trial: { origin: t.origin, trialId: t.trialId, ...(t.draftOwner === undefined ? {} : { draftOwner: t.draftOwner }), ...(t.origin === 'review' && t.reviewSource !== undefined ? { reviewSource: t.reviewSource } : {}) } });
    }
    const trialRoots = new Map(trialRefs.map((r) => [r.root.name, r]));
    const overridden: AuthoringSetResult['overridden'] = [];
    const kept = base.filter((r) => {
      const t = trialRoots.get(r.root.name);
      if (t === undefined) return true;
      overridden.push({ sha256: r.sha256, name: r.root.name, byTrial: t.trial!.trialId });
      return false;
    });
    const set = [...kept, ...trialRefs].toSorted((x, y) => x.sha256.localeCompare(y.sha256));
    return { set, excluded, overridden, removed };
  }
}

/**
 * Spec 049 AC4 (security L1): the trial source of an authoring instance with platform review items completed from
 * `platform_market_trial_ref` — no actor parameter; the member comes from the instance row and the version from the trial
 * row. Any error, or no row, makes the item not admissible (it is removed at this resolve; the composition does not fail).
 */
export function withPlatformReviewRefs(source: AuthoringTrialSource, ref: (tenantId: string, instanceId: string, trialId: string) => Promise<Omit<PluginArchiveRef, 'trial'> | undefined>): AuthoringTrialSource {
  return {
    remove: (tenantId, memberId, trialId, reason) => source.remove(tenantId, memberId, trialId, reason),
    trials: async (tenantId, memberId, instanceId) => {
      const rows = await source.trials(tenantId, memberId, instanceId);
      return Promise.all(rows.map(async (t): Promise<AuthoringTrial> => {
        if (t.origin !== 'review' || t.platformVersionId === undefined) return t;
        const { ref: _none, ...row } = t;
        let r: Omit<PluginArchiveRef, 'trial'> | undefined;
        try {
          r = await ref(tenantId, instanceId, t.trialId);
        } catch {
          r = undefined;
        }
        return r === undefined || r.sha256 !== t.sha256 ? { ...row, reviewSource: 'platform', admissible: false } : { ...row, reviewSource: 'platform', admissible: true, ref: r };
      }));
    },
  };
}
