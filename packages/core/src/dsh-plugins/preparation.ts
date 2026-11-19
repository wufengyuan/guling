// Profile preparation planning (spec 040 design 3.3): pure functions over the effective plugin set, the last successful
// preparation record and the kernel's capabilities. The pool (runtime-pool.ts) executes the plan.
import { MAX_BUILD_PACKAGES, type CompositionPolicy, type KernelCapabilities, type KernelRow } from '@guling/kernel-port';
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
  outcome: 'preparing' | 'ok' | 'failed' | 'refused';
  failureCode: string | null;
  rebuilt: boolean;
  rebuildReason: RebuildReason | null;
  quarantine: QuarantineReport | null;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
}

export type RebuildReason = 'executable-left' | 'verify-failed' | 'mount-type-mismatch' | 'kernel-changed' | 'archive-inadmissible';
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
    executable: executableNow(ref, localTools) || (!rebuilding && prev?.plugins.find((p) => p.sha256 === ref.sha256)?.executable === true),
    ...(ref.fixture === true ? { fixture: true as const } : {}),
  }));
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
  prev: Pick<PreparationRecord, 'plugins' | 'kernelVersion' | 'memberDisabledRows'> | undefined,
  next: { plugins: readonly { sha256: string }[]; kernelVersion: string; memberDisabledRows?: readonly string[]; rowArchive?: ReadonlyMap<string, string> },
  reasons: readonly RebuildReason[] = [],
): RebuildReason | undefined {
  if (reasons.includes('archive-inadmissible')) return 'archive-inadmissible';
  if (reasons.includes('verify-failed')) return 'verify-failed';
  if (reasons.includes('mount-type-mismatch')) return 'mount-type-mismatch';
  if (prev === undefined) return undefined;
  if (prev.kernelVersion !== next.kernelVersion) return 'kernel-changed';
  const keep = new Set(next.plugins.map((p) => p.sha256));
  if (prev.plugins.some((p) => p.executable && !keep.has(p.sha256))) return 'executable-left';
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

export const referenceMissing = () => new DomainError('unavailable', '插件准备失败（参考行缺失），请联系管理员', { publicCode: 'profile-preparation-failed' });

/** Expected rows: the dialect's base rows with every archive's reference rows applied (by row id). */
export function expectedRows(base: readonly KernelRow[], set: readonly PluginArchiveRef[], kernelVersion: string, policy: CompositionPolicy, memberDisabledRows: readonly string[] = []): KernelRow[] {
  const rows = new Map(base.map((r) => [r.id, { ...r }]));
  for (const ref of set) {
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

/** Exact comparison by (id, owning bundle, enabled, opaque condition); only counts are reported. */
export function compareRows(actual: readonly KernelRow[], expected: readonly KernelRow[]): { equal: boolean; diff: RowDiff } {
  const a = new Map(actual.map((r) => [r.id, r]));
  const e = new Map(expected.map((r) => [r.id, r]));
  const diff: RowDiff = { extra: 0, missing: 0, bundle: 0, enabled: 0 };
  for (const [id, r] of a) {
    const x = e.get(id);
    if (x === undefined) diff.extra++;
    else {
      if (x.bundle !== r.bundle) diff.bundle++;
      if (x.enabled !== r.enabled || (x.condition ?? null) !== (r.condition ?? null)) diff.enabled++;
    }
  }
  for (const id of e.keys()) if (!a.has(id)) diff.missing++;
  if (actual.length !== a.size) diff.extra += actual.length - a.size;
  return { equal: diff.extra + diff.missing + diff.bundle + diff.enabled === 0, diff };
}

export type ServedFailure = 'not-traceable' | 'build-not-approved' | 'build-closure-unverifiable';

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
export function checkServed(served: readonly { name: string; version: string }[], set: readonly PluginArchiveRef[], admission?: readonly BuildAdmissionRow[]): { failure?: ServedFailure; lockDiff: { notServed: string[]; count: number }; builds?: ServedTriple[] } {
  const all = new Set<string>();
  for (const ref of set) for (const p of ref.packages) all.add(`${p.name}@${p.version}`);
  const seen = new Set(served.map((s) => `${s.name}@${s.version}`));
  const notServed = [...all].filter((k) => !seen.has(k)).toSorted();
  const lockDiff = { notServed: notServed.slice(0, 200), count: notServed.length };
  const { triples, untraceable } = servedTriples(served, set);
  if (untraceable) return { failure: 'not-traceable', lockDiff };
  const scripted = triples.filter((t) => t.hasInstallScript);
  if (scripted.length === 0) return { lockDiff };
  const row = (t: ServedTriple) => admission?.find((r) => r.name === t.name && r.version === t.version && r.integrity === t.integrity);
  if (admission === undefined || scripted.some((t) => row(t)?.approved !== true)) return { failure: 'build-not-approved', lockDiff };
  if (triples.some((t) => row(t)?.publicRecord !== true)) return { failure: 'build-closure-unverifiable', lockDiff };
  if (scripted.length > MAX_BUILD_PACKAGES) return { failure: 'build-not-approved', lockDiff };
  return { lockDiff, builds: scripted };
}
