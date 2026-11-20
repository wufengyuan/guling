// Spec 041 AC20: `pnpm plugin-archive:pack <name@version>` (outside the domain, on a build machine with registry access).
// Resolves the exact root and its transitive dependencies from a registry (exact, ^ and ~ ranges only — conservative),
// verifies every tarball against the registry's `dist.integrity`, applies the intake's dependency-spec rules and writes
// the canonical archive plus the public registry records (name, version, integrity, registry). Deviation (design
// revision record): the archive lock file is written from the resolved closure, not by `pnpm install --lockfile-only`
// (the intake requires it to equal the package list exactly; it is display-only afterwards).
import { archiveBytes, ArchiveBuildError, registryClient, resolveClosure, type RegistryFetch } from '@guling/core/archive-build';

export interface RegistryRecord {
  name: string;
  version: string;
  integrity: string;
}

type Fetch = RegistryFetch;

const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function parseSpec(spec: string): { name: string; version: string } {
  const at = spec.lastIndexOf('@');
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (at <= 0 || !NAME.test(name) || !EXACT.test(version)) throw new ArchiveBuildError(`pack needs an exact package spec name@x.y.z: ${spec}`);
  return { name, version };
}


/** Packs `spec` from `registry` into an ADR-0047 archive with its public registry records. */
export async function packFromRegistry(spec: string, o: { registry: string; fetch?: Fetch }): Promise<{ bytes: Buffer; sha256: string; records: RegistryRecord[]; registry: string }> {
  const f: Fetch = o.fetch ?? ((url) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) }));
  const base = o.registry.replace(/\/+$/, '');
  const root = parseSpec(spec);
  const rootPkg = await registryClient({ registry: base, fetch: f }).fetchPackage(root.name, root.version);
  const deps = await resolveClosure(rootPkg, { registry: base, fetch: f });
  const { bytes, sha256 } = archiveBytes(rootPkg, deps);
  const records = [rootPkg, ...deps].map((p) => ({ name: p.name, version: p.version, integrity: p.integrity }));
  return { bytes, sha256, records, registry: base };
}
