// Registry rules of a package view (spec 041 design 5.2; extracted from apps/package-source, spec 040 AC4): shared by the
// package source and the intake sandbox's loopback view registry. Metadata lists only the view's versions; a dependency
// specifier that is not a registry version or range refuses the metadata; one name@version with two integrity values in
// the view refuses both metadata and file. Self-contained apart from `isRegistrySpec` (copied into the sandbox root).
import { isRegistrySpec } from './classify.ts';

export interface ViewPackage {
  name: string;
  version: string;
  integrity: string;
  file: string;
  manifest: Record<string, unknown>;
}

export class ViewRefusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

function assertNoConflict(list: readonly ViewPackage[]): void {
  const byVersion = new Map<string, Set<string>>();
  for (const p of list) byVersion.set(p.version, (byVersion.get(p.version) ?? new Set()).add(p.integrity));
  if ([...byVersion.values()].some((s) => s.size > 1)) throw new ViewRefusal(409, 'name-version-conflict-in-view');
}

/** The package file to serve for `name@version` (the caller re-checks the bytes against `integrity`). */
export function viewTarball(candidates: readonly ViewPackage[]): ViewPackage {
  if (candidates.length === 0) throw new ViewRefusal(404, 'not-in-view');
  assertNoConflict(candidates);
  return candidates[0]!;
}

/** Registry metadata ("packument") of one name restricted to the view. Tarball URLs point at the sandbox loopback. */
export function viewPackument(name: string, candidates: readonly ViewPackage[], tarballBase = 'http://127.0.0.1:18082'): Record<string, unknown> {
  if (candidates.length === 0) throw new ViewRefusal(404, 'not-in-view');
  assertNoConflict(candidates);
  const versions: Record<string, unknown> = {};
  for (const p of candidates) {
    for (const field of DEP_FIELDS) {
      const deps = p.manifest[field];
      if (deps !== undefined && (deps === null || typeof deps !== 'object' || Object.values(deps).some((s) => !isRegistrySpec(s)))) throw new ViewRefusal(409, 'non-registry-spec');
    }
    versions[p.version] = { ...p.manifest, name: p.name, version: p.version, dist: { tarball: `${tarballBase}/${p.name}/-/${p.file}`, integrity: p.integrity } };
  }
  const latest = candidates.map((p) => p.version).toSorted().at(-1)!;
  return { name, 'dist-tags': { latest }, versions };
}
