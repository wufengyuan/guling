// Effective plugin set of a personal key (spec 040 design 3.1). 9.2: the fixture plugin set (development and tests only,
// AC20); 9.3 implements the install table behind the same port (`market/installs.ts`; `NoPlugins` removed). A source error is never an empty set (AC13).
import { createHash } from 'node:crypto';
import type { CompositionPolicy, KernelRow } from '@guling/kernel-port';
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
  packages: { name: string; version: string; integrity: string; hasInstallScript: boolean }[];
  /** Per kernel version and policy: rows the archive adds or changes (reference preparation). */
  referenceRows: Record<string, Partial<Record<CompositionPolicy, KernelRow[]>> & { prepareFails?: boolean }>;
  /** Market versions (spec 041 AC15): the compatible kernel versions; undefined is incompatible except for fixtures. */
  kernelVersions?: string[];
  /** A development fixture (spec 040 AC20); written onto the preparation record as `fixture: true`. */
  fixture?: boolean;
  /** Market origin (spec 041), for `me/plugins` and logs. */
  origin?: { source: 'platform' | 'tenant'; entryId: string; versionId: string; scope: 'tenant' | 'space' | 'member' };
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
      return { ...ref, label, fixture: true };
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
