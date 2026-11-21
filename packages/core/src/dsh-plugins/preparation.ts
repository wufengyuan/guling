// Profile preparation planning (spec 040 design 3.3): pure functions over the effective plugin set, the last successful
// preparation record and the kernel's capabilities. The pool (runtime-pool.ts) executes the plan.
import { MAX_BUILD_PACKAGES, type CompositionPolicy, type KernelCapabilities, type KernelRow, type ProfilePreparation } from '@guling/kernel-port';
import { DomainError } from '../errors.ts';
import type { PluginArchiveRef } from './effective-set.ts';

export interface PreparedPlugin {
  sha256: string;
  name: string;
  version: string;
  /** Sticky: executable at any composition since the last rebuild (or first preparation). */
  executable: boolean;
  /** A development fixture (spec 041 AC16): the only fixture mark the start-time admissibility check accepts. */
  fixture?: true;
  /** Spec 043 AC9: an authoring trial item (absent: installed); `draftOwner` for drafts (rebuild exemption, condition 1). */
  origin?: 'draft' | 'review';
  trialId?: string;
  draftOwner?: string;
}

export interface PreparationRecord {
  id: string;
  tenantId: string;
  instanceId: string;
  generation: number;
  attempt: number;
  kernelVersion: string;
  capabilityPolicy: CompositionPolicy;
  compositionHash: Buffer;
  plugins: PreparedPlugin[];
  /** Spec 042 AC6: the member's row disables in effect for this generation's start (rebuild rule). */
  memberDisabledRows?: string[];
  /** Spec 043 AC9 condition 3: review taint, computed only from the compositions (`reviewTaintedOf`). */
  reviewTainted?: boolean;
  outcome: 'preparing' | 'ok' | 'failed' | 'refused';
  failureCode: string | null;
  rebuilt: boolean;
  rebuildReason: RebuildReason | null;
  quarantine: QuarantineReport | null;
  /**
   * Spec 050: the packages this generation actually fetched (the relay's served list). A verify-only record carries the
   * generation's last successful record's list forward, so it survives the 20-record retention.
   */
  served?: { name: string; version: string }[];
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
}

export type RebuildReason = 'executable-left' | 'verify-failed' | 'mount-type-mismatch' | 'kernel-changed' | 'archive-inadmissible' | 'draft-row-rejected' | 'member-reset' | 'member-removed';
export interface QuarantineReport {
  dir: string | null;
  moved: number;
  gitConfigs: number;
  removedKeys: number;
  fallbackDirs: number;
}

/** `executableNow` (design 3.1): statically executable, or carrying skills while the space allows local tools. */
export const executableNow = (ref: Pick<PluginArchiveRef, 'executableStatic' | 'hasSkills'>, localTools: boolean): boolean => ref.executableStatic || (localTools && ref.hasSkills);

/** The plugin set of the next composition with sticky executable flags carried over from `prev` (unless rebuilt). */
export function nextPlugins(set: readonly PluginArchiveRef[], localTools: boolean, prev: Pick<PreparationRecord, 'plugins'> | undefined, rebuilding: boolean): PreparedPlugin[] {
  return set.map((ref) => ({
    sha256: ref.sha256,
    name: ref.root.name,
    version: ref.root.version,
    // Spec 043 AC8: a draft always counts as executable (its classification is not trusted).
    executable: ref.trial?.origin === 'draft' || executableNow(ref, localTools) || (!rebuilding && prev?.plugins.find((p) => p.sha256 === ref.sha256)?.executable === true),
    ...(ref.fixture === true ? { fixture: true as const } : {}),
    ...(ref.trial === undefined ? {} : { origin: ref.trial.origin, trialId: ref.trial.trialId, ...(ref.trial.draftOwner === undefined ? {} : { draftOwner: ref.trial.draftOwner }) }),
  }));
}

/**
 * Spec 043 AC9 condition 3 (the only source of the taint): a generation is tainted when it holds any review item, or the
 * previous one was tainted and no rebuild happened in between. A rebuild while a review item is still there does not clear it.
 */
export function reviewTaintedOf(prev: Pick<PreparationRecord, 'reviewTainted'> | undefined, plugins: readonly Pick<PreparedPlugin, 'origin'>[], rebuiltSincePrev: boolean): boolean {
  return plugins.some((p) => p.origin === 'review') || (prev?.reviewTainted === true && !rebuiltSincePrev);
}

/** Facts for the authoring rebuild exemption (spec 043 AC9 conditions 1, 2, 4), gathered by the caller from the database. */
export interface AuthoringRebuildContext {
  instanceClass: 'authoring' | 'personal' | string;
  memberId: string;
  /** Archive hashes of any tenant market version, platform version or review item (a draft with such a hash is not exempt). */
  marketShas: ReadonlySet<string>;
  /** Hashes on a revocation list or left for a security reason (never exempt). */
  securityShas: ReadonlySet<string>;
}

/** Composition policy (design 2.1): the personal set only with per-entry read-only profiles; otherwise the baseline. */
export function compositionPolicyFor(caps: Pick<KernelCapabilities, 'personalComposition' | 'externalProfileDir'>, localTools: boolean): CompositionPolicy {
  if (!caps.personalComposition || caps.externalProfileDir !== 'per-entry') return 'baseline';
  return localTools ? 'personal' : 'personal-no-local-tools';
}

/** Without profile preparation a non-empty effective set refuses the session (503 `plugins-unsupported`). */
export function assertPluginsSupported(caps: Pick<KernelCapabilities, 'profilePreparation'>, set: readonly unknown[]): void {
  if (caps.profilePreparation === 'none' && set.length > 0) throw new DomainError('unavailable', '当前内核版本不支持插件，请联系管理员', { publicCode: 'plugins-unsupported' });
}

/** A new generation is prepared when there is no successful one, or the plugin set or the kernel version changed. */
export function needsPreparation(prev: Pick<PreparationRecord, 'plugins' | 'kernelVersion'> | undefined, next: { plugins: readonly { sha256: string }[]; kernelVersion: string }): boolean {
  if (prev === undefined) return true;
  if (prev.kernelVersion !== next.kernelVersion) return true;
  const a = prev.plugins.map((p) => p.sha256).toSorted().join(',');
  const b = next.plugins.map((p) => p.sha256).toSorted().join(',');
  return a !== b;
}

/**
 * Rebuild triggers (design 3.3, AC7): a sticky-executable archive of `prev` left the set (uninstalled, other version,
 * withdrawn, kernel incompatibility …), a failed verification, a mount type mismatch, or a kernel version change.
 */
export function needsRebuild(
  prev: Pick<PreparationRecord, 'plugins' | 'kernelVersion' | 'memberDisabledRows' | 'reviewTainted'> | undefined,
  next: { plugins: readonly { sha256: string }[]; kernelVersion: string; memberDisabledRows?: readonly string[]; rowArchive?: ReadonlyMap<string, string> },
  reasons: readonly RebuildReason[] = [],
  authoring?: AuthoringRebuildContext,
): RebuildReason | undefined {
  if (reasons.includes('member-reset')) return 'member-reset';
  if (reasons.includes('draft-row-rejected')) return 'draft-row-rejected';
  if (reasons.includes('archive-inadmissible')) return 'archive-inadmissible';
  if (reasons.includes('verify-failed')) return 'verify-failed';
  if (reasons.includes('mount-type-mismatch')) return 'mount-type-mismatch';
  if (prev === undefined) return undefined;
  if (prev.kernelVersion !== next.kernelVersion) return 'kernel-changed';
  const keep = new Set(next.plugins.map((p) => p.sha256));
  if (prev.plugins.some((p) => p.executable && !keep.has(p.sha256) && !draftExempt(prev, p, authoring))) return 'executable-left';
  // Spec 042 AC6 (ADR-0045 note): disabling a row of an archive executable since the last rebuild counts as that archive
  // leaving the set; re-enabling a row never rebuilds.
  const before = new Set(prev.memberDisabledRows ?? []);
  for (const row of next.memberDisabledRows ?? []) {
    if (before.has(row)) continue;
    const sha = next.rowArchive?.get(row);
    if (sha !== undefined && prev.plugins.some((p) => p.sha256 === sha && p.executable)) return 'executable-left';
  }
  return undefined;
}

/**
 * Spec 043 AC9 (coordinator decision 1): the member's own draft leaving the trial set does not rebuild when ALL hold — it
 * came from a draft trial row owned by the instance's member (by trial row, never by hash: a hash that is also a market,
 * platform or review archive is not exempt), it did not leave for a security reason, the previous generation is not review
 * tainted, and the instance is an authoring instance.
 */
function draftExempt(prev: Pick<PreparationRecord, 'reviewTainted'>, p: PreparedPlugin, a: AuthoringRebuildContext | undefined): boolean {
  if (a === undefined || a.instanceClass !== 'authoring') return false;
  if (p.origin !== 'draft' || p.trialId === undefined || p.draftOwner === undefined || p.draftOwner !== a.memberId) return false;
  if (a.marketShas.has(p.sha256) || a.securityShas.has(p.sha256)) return false;
  return prev.reviewTainted !== true;
}

export const referenceMissing = () => new DomainError('unavailable', '插件准备失败（参考行缺失），请联系管理员', { publicCode: 'profile-preparation-failed' });

/** Expected rows: the dialect's base rows with every archive's reference rows applied (by row id). */
export function expectedRows(base: readonly KernelRow[], set: readonly PluginArchiveRef[], kernelVersion: string, policy: CompositionPolicy, memberDisabledRows: readonly string[] = []): KernelRow[] {
  const rows = new Map(base.map((r) => [r.id, { ...r }]));
  for (const ref of set) {
    // Spec 043 AC9: a draft has no reference rows (its new rows are judged as observed rows by `compareRows`).
    if (ref.trial?.origin === 'draft') continue;
    const byVersion = ref.referenceRows[kernelVersion];
    const list = byVersion?.[policy];
    if (byVersion === undefined || byVersion.prepareFails === true || list === undefined) throw referenceMissing();
    for (const r of list) rows.set(r.id, { ...r });
  }
  // Spec 042 AC6: rows the member disabled in the last patch layer are expected disabled.
  for (const id of memberDisabledRows) {
    const r = rows.get(id);
    if (r !== undefined) rows.set(id, { ...r, enabled: false });
  }
  return [...rows.values()];
}

export interface RowDiff {
  extra: number;
  missing: number;
  bundle: number;
  enabled: number;
}

/**
 * Exact comparison by (id, owning bundle, enabled, opaque condition); only counts are reported. Spec 043 AC9: with drafts,
 * an actual row that is not expected is accepted as an observed row of a draft only when its owning bundle is exactly a
 * draft's root package, its id is not expected, its id occurs once in the actual list, and it is not of a mandatory-disabled
 * category (or is disabled). Any other unexpected row fails as `draftRowRejected`.
 */
export function compareRows(actual: readonly KernelRow[], expected: readonly KernelRow[], drafts?: { roots: ReadonlySet<string>; mandatoryDisabled: (id: string) => boolean }): { equal: boolean; diff: RowDiff; observed: Record<string, string[]>; draftRowRejected: boolean } {
  const a = new Map(actual.map((r) => [r.id, r]));
  const e = new Map(expected.map((r) => [r.id, r]));
  const diff: RowDiff = { extra: 0, missing: 0, bundle: 0, enabled: 0 };
  const observed: Record<string, string[]> = {};
  let draftRowRejected = false;
  const count = new Map<string, number>();
  for (const r of actual) count.set(r.id, (count.get(r.id) ?? 0) + 1);
  for (const [id, r] of a) {
    const x = e.get(id);
    if (x === undefined && drafts !== undefined) {
      const ok = drafts.roots.has(r.bundle) && count.get(id) === 1 && (!drafts.mandatoryDisabled(id) || !r.enabled);
      if (ok) (observed[r.bundle] ??= []).push(id);
      else {
        draftRowRejected = drafts.roots.has(r.bundle) || draftRowRejected;
        diff.extra++;
      }
      continue;
    }
    if (x === undefined) diff.extra++;
    else {
      if (x.bundle !== r.bundle) diff.bundle++;
      if (x.enabled !== r.enabled || (x.condition ?? null) !== (r.condition ?? null)) diff.enabled++;
    }
  }
  for (const id of e.keys()) if (!a.has(id)) diff.missing++;
  if (actual.length !== a.size) {
    diff.extra += actual.length - a.size;
    if (drafts !== undefined) draftRowRejected = true;
  }
  for (const list of Object.values(observed)) list.sort();
  return { equal: diff.extra + diff.missing + diff.bundle + diff.enabled === 0, diff, observed, draftRowRejected };
}

export type ServedFailure = 'not-traceable' | 'build-not-approved' | 'build-closure-unverifiable' | 'authoring-build-unsupported';

export interface ServedTriple {
  name: string;
  version: string;
  integrity: string;
  hasInstallScript: boolean;
}

/** Spec 041 AC13: per served triple, an effective build approval and an identical public registry record (`market_build_admission`). */
export interface BuildAdmissionRow {
  name: string;
  version: string;
  integrity: string;
  approved: boolean;
  publicRecord: boolean;
}

/**
 * Served packages as full triples (spec 041 AC13): the integrity value comes from the view's archives; the same triple in
 * several archives has an install script when any archive says so (union). A name@version with two integrity values in
 * the view, or not in it at all, is untraceable.
 */
export function servedTriples(served: readonly { name: string; version: string }[], set: readonly PluginArchiveRef[]): { triples: ServedTriple[]; untraceable: boolean } {
  const union = new Map<string, Map<string, boolean>>();
  for (const ref of set) {
    for (const p of ref.packages) {
      const k = `${p.name}@${p.version}`;
      const m = union.get(k) ?? new Map<string, boolean>();
      m.set(p.integrity, (m.get(p.integrity) ?? false) || p.hasInstallScript);
      union.set(k, m);
    }
  }
  const triples: ServedTriple[] = [];
  for (const s of served) {
    const m = union.get(`${s.name}@${s.version}`);
    if (m === undefined || m.size !== 1) return { triples, untraceable: true };
    const [integrity, hasInstallScript] = [...m.entries()][0]!;
    triples.push({ name: s.name, version: s.version, integrity, hasInstallScript });
  }
  return { triples, untraceable: false };
}

/**
 * "Served packages" instead of lock files (spec 040 design 5.3; spec 041 AC13): every package file the relay recorded
 * must belong to an archive of the view (full triple). Served packages with an install script must be a subset of the
 * approved triples; a generation that builds needs every served triple identical to a public registry record. Without
 * admission rows (9.2 behaviour, or an admission read that failed) any install script refuses the composition.
 * `lockDiff`: archive lock entries that were not fetched (e.g. platform-conditional optional dependencies).
 */
export function checkServed(served: readonly { name: string; version: string }[], set: readonly PluginArchiveRef[], admission?: readonly BuildAdmissionRow[], opts: { noBuilds?: boolean } = {}): { failure?: ServedFailure; lockDiff: { notServed: string[]; count: number }; builds?: ServedTriple[] } {
  const all = new Set<string>();
  for (const ref of set) for (const p of ref.packages) all.add(`${p.name}@${p.version}`);
  const seen = new Set(served.map((s) => `${s.name}@${s.version}`));
  const notServed = [...all].filter((k) => !seen.has(k)).toSorted();
  const lockDiff = { notServed: notServed.slice(0, 200), count: notServed.length };
  const { triples, untraceable } = servedTriples(served, set);
  if (untraceable) return { failure: 'not-traceable', lockDiff };
  const scripted = triples.filter((t) => t.hasInstallScript);
  if (scripted.length === 0) return { lockDiff };
  // Spec 043 AC9 (coordinator decision 5): an authoring generation never builds.
  if (opts.noBuilds === true) return { failure: 'authoring-build-unsupported', lockDiff };
  const row = (t: ServedTriple) => admission?.find((r) => r.name === t.name && r.version === t.version && r.integrity === t.integrity);
  if (admission === undefined || scripted.some((t) => row(t)?.approved !== true)) return { failure: 'build-not-approved', lockDiff };
  if (triples.some((t) => row(t)?.publicRecord !== true)) return { failure: 'build-closure-unverifiable', lockDiff };
  if (scripted.length > MAX_BUILD_PACKAGES) return { failure: 'build-not-approved', lockDiff };
  return { lockDiff, builds: scripted };
}

// ── Spec 050: packages plugin rows may load ──────────────────────────────────────────────────────────────────────────

/**
 * Spec 050 AC3: the kernel's restricted rows of a verify output. Without the kernel's check (`checked: false`) callers
 * refuse any non-empty plugin set and reject every archive (fail closed); `rows` is then empty.
 */
export function restrictedRowsOf(prep: ProfilePreparation, stdout: string, policy: CompositionPolicy, ownPackages: ReadonlySet<string>): { rows: string[]; checked: boolean } {
  if (prep.restrictedPluginRows === undefined) return { rows: [], checked: false };
  return { rows: prep.restrictedPluginRows(stdout, policy, ownPackages), checked: true };
}

/**
 * Spec 050 AC5: any restricted row not owned by a draft root → `kernel-package-row` (wins, never rebuilt); only draft
 * rows → `draft-row-rejected` (spec 043 AC9 rebuild and hint); none → undefined. Security review L2: with drafts in the set
 * and `archiveRoots` given, a row owned by no archive of the set (a base section patched by some archive, or an unknown
 * id) counts with the draft rows — the draft may be its author, so the rebuild-once path is taken; the second verify
 * still refuses. Without drafts every such row is `kernel-package-row`.
 */
export function restrictedVerdict(restricted: readonly string[], rows: readonly KernelRow[], draftRoots: ReadonlySet<string>, archiveRoots?: ReadonlySet<string>): 'draft-row-rejected' | 'kernel-package-row' | undefined {
  if (restricted.length === 0) return undefined;
  const bundleOf = new Map(rows.map((r) => [r.id, r.bundle]));
  const draftLike = (id: string) => {
    const bundle = bundleOf.get(id);
    if (bundle !== undefined && draftRoots.has(bundle)) return true;
    return draftRoots.size > 0 && archiveRoots !== undefined && (bundle === undefined || !archiveRoots.has(bundle));
  };
  return restricted.every(draftLike) ? 'draft-row-rejected' : 'kernel-package-row';
}

/** Spec 050 AC4.2: the package named after a `node_modules/` segment of an archive path (`@scope/name` or `name`). */
function nodeModulesPackages(path: string): string[] {
  const parts = path.split('/');
  const out: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] !== 'node_modules') continue;
    const first = parts[i + 1]!;
    if (first.startsWith('@')) {
      if (parts[i + 2] !== undefined) out.push(`${first}/${parts[i + 2]}`);
      else out.push(first);
    } else out.push(first);
  }
  return out;
}

/**
 * Spec 050 AC4.2 / AC5.1: whether an archive carries a package of a kernel's own scope — a package name, a
 * `bundledDependencies` name, or a file path through `node_modules/<scope>/…`. Judged by every given kernel's
 * `kernelScopePackage`; a kernel without it counts every package as in scope (fail closed). Callers pass only kernels
 * with profile preparation.
 */
export function kernelScopeContent(preps: readonly ProfilePreparation[], pkgs: readonly { name: string; bundled?: readonly string[] }[], paths: readonly string[] = []): boolean {
  const names = [...pkgs.flatMap((p) => [p.name, ...(p.bundled ?? [])]), ...paths.flatMap(nodeModulesPackages)];
  if (names.length === 0) return false;
  return preps.some((prep) => (prep.kernelScopePackage === undefined ? true : names.some((n) => prep.kernelScopePackage!(n))));
}

/**
 * Spec 050 design §5: the composition's own packages a plugin row may load — statically loadable (`loadable === true`;
 * absent counts as not loadable) and actually fetched (by name in `served`).
 */
export function ownPackagesOf(set: readonly { packages: readonly { name: string; loadable?: boolean }[] }[], served: readonly { name: string }[]): Set<string> {
  const fetched = new Set(served.map((s) => s.name));
  const out = new Set<string>();
  for (const ref of set) for (const p of ref.packages) if (p.loadable === true && fetched.has(p.name)) out.add(p.name);
  return out;
}

/**
 * Spec 050 (security review L4): the archive hash behind each restricted row, by owning bundle = archive root (deduplicated;
 * a row of a base section, or of no archive in the set, is `null`). No row ids or package names leave this function.
 */
export function restrictedArchives(restricted: readonly string[], rows: readonly KernelRow[], set: readonly Pick<PluginArchiveRef, 'sha256' | 'root'>[]): (string | null)[] {
  const bundleOf = new Map(rows.map((r) => [r.id, r.bundle]));
  const out: (string | null)[] = [];
  for (const id of restricted) {
    const sha = set.find((ref) => ref.root.name === bundleOf.get(id))?.sha256 ?? null;
    if (!out.includes(sha)) out.push(sha);
  }
  return out;
}
