// Effective plugin set from install records (spec 041 design 2.3, AC15): pure merge, narrowing and kernel compatibility.
// `InstallPluginSet` (apps/server) reads the rows and calls these; a read error is `plugin-set-unavailable`, never empty.
import type { CompositionPolicy, KernelRow } from '@guling/kernel-port';
import type { PluginArchiveRef } from '../dsh-plugins/effective-set.ts';
import type { MarketSource, VersionState } from './types.ts';

export type InstallScope = 'tenant' | 'space' | 'member';
export interface InstallRow {
  id: string;
  kind: 'install' | 'disable';
  scope: InstallScope;
  spaceId: string | null;
  memberId: string | null;
  source: MarketSource | null;
  entryId: string | null;
  packageName: string;
  versionId: string | null;
  sha256: string | null;
}
export interface VersionInfo {
  source: MarketSource;
  versionId: string;
  entryId: string;
  entryTitle: string;
  state: VersionState;
  /** Platform only: the entry is opened for the tenant (tenant versions: always true). */
  opened: boolean;
  blocked: boolean;
  ref: PluginArchiveRef;
}
export type OverrideReason = 'narrower-scope' | 'not-opened' | 'revoked' | 'blocked' | 'incompatible' | 'member-installs-off' | 'unavailable';
export interface EffectiveEntry {
  install: InstallRow;
  version: VersionInfo;
}
export interface EffectiveResult {
  effective: EffectiveEntry[];
  overridden: { install: InstallRow; reason: OverrideReason }[];
  disabled: InstallRow[];
}

const RANK: Record<InstallScope, number> = { member: 3, space: 2, tenant: 1 };

export function effectiveInstalls(o: {
  installs: readonly InstallRow[];
  versions: ReadonlyMap<string, VersionInfo>;
  revokedShas: ReadonlySet<string>;
  memberId: string;
  spaceId: string;
  allowMemberInstalls: boolean;
}): EffectiveResult {
  const overridden: EffectiveResult['overridden'] = [];
  const candidates: EffectiveEntry[] = [];
  for (const i of o.installs) {
    if (i.kind !== 'install') continue;
    const applies = i.scope === 'tenant' || (i.scope === 'space' && i.spaceId === o.spaceId) || (i.scope === 'member' && i.memberId === o.memberId);
    if (!applies) continue;
    if (i.scope === 'member' && !o.allowMemberInstalls) {
      overridden.push({ install: i, reason: 'member-installs-off' });
      continue;
    }
    const v = i.versionId === null ? undefined : o.versions.get(i.versionId);
    if (v === undefined || v.ref.sha256 !== i.sha256) overridden.push({ install: i, reason: 'unavailable' });
    else if (!v.opened) overridden.push({ install: i, reason: 'not-opened' });
    else if (v.state === 'revoked' || o.revokedShas.has(v.ref.sha256)) overridden.push({ install: i, reason: 'revoked' });
    else if (v.state !== 'published' && v.state !== 'withdrawn') overridden.push({ install: i, reason: 'unavailable' });
    else if (v.blocked) overridden.push({ install: i, reason: 'blocked' });
    else candidates.push({ install: i, version: v });
  }
  const byName = new Map<string, EffectiveEntry>();
  for (const c of candidates.toSorted((a, b) => RANK[b.install.scope] - RANK[a.install.scope] || a.install.id.localeCompare(b.install.id))) {
    if (byName.has(c.install.packageName)) overridden.push({ install: c.install, reason: 'narrower-scope' });
    else byName.set(c.install.packageName, c);
  }
  const disabled = o.installs.filter((i) => i.kind === 'disable' && ((i.scope === 'space' && i.spaceId === o.spaceId) || (i.scope === 'member' && i.memberId === o.memberId)));
  const off = new Set(disabled.map((d) => d.packageName));
  const effective = [...byName.values()].filter((e) => !off.has(e.install.packageName)).toSorted((a, b) => a.version.ref.sha256.localeCompare(b.version.ref.sha256));
  return { effective, overridden, disabled };
}

/**
 * Kernel compatibility (AC15): a market version lists its kernel versions; an undefined list is incompatible, except a
 * fixture in the development form (spec 040 AC20, kept from 9.2).
 */
export function compatibleWith<T extends Pick<PluginArchiveRef, 'kernelVersions' | 'fixture'> & { trial?: PluginArchiveRef['trial'] }>(set: readonly T[], kernelVersion: string, o: { fixturesExempt: boolean }): T[] {
  // Spec 043 AC9: an author's own draft has no reference preparation (no kernel list); it is tried on the authoring
  // instance's kernel as it is, and the preparation's row check decides (observed rows, draft-row-rejected).
  return set.filter((r) => (r.kernelVersions === undefined ? (o.fixturesExempt && r.fixture === true) || r.trial?.origin === 'draft' : r.kernelVersions.includes(kernelVersion)));
}

/** A member's stored row disable (spec 042 AC6; member-wide across spaces). */
export interface RowDisable {
  id: string;
  packageName: string;
  rowId: string;
}

/**
 * Spec 042 AC6 (security review M5): the row disables in effect = the stored ones ∩ (rows the archives of the effective
 * set add for this kernel version and policy − the dialect's base rows). Returns sorted row ids and the archive of each.
 */
export function memberDisabledRows(
  set: readonly PluginArchiveRef[],
  stored: readonly RowDisable[],
  kernelVersion: string,
  policy: CompositionPolicy,
  baseRowIds: ReadonlySet<string>,
): { rows: string[]; rowArchive: Map<string, string> } {
  const rowArchive = new Map<string, string>();
  for (const ref of set) {
    for (const r of pluginRowsOf(ref, kernelVersion, policy, baseRowIds)) {
      if (stored.some((d) => d.packageName === ref.root.name && d.rowId === r.id)) rowArchive.set(r.id, ref.sha256);
    }
  }
  return { rows: [...rowArchive.keys()].toSorted(), rowArchive };
}

/** The rows an archive adds for a kernel version and policy, without base rows (empty when not recorded). */
export function pluginRowsOf(ref: PluginArchiveRef, kernelVersion: string, policy: CompositionPolicy, baseRowIds: ReadonlySet<string>): KernelRow[] {
  const list = ref.referenceRows[kernelVersion]?.[policy] ?? [];
  return list.filter((r) => !baseRowIds.has(r.id));
}
