// Spec 041 AC20: `pnpm plugin-archive:pack <name@version>` (outside the domain, on a build machine with registry access).
// Resolves the exact root and its transitive dependencies from a registry (exact, ^ and ~ ranges only — conservative),
// verifies every tarball against the registry's `dist.integrity`, applies the intake's dependency-spec rules and writes
// the canonical archive plus the public registry records (name, version, integrity, registry). Deviation (design
// revision record): the archive lock file is written from the resolved closure, not by `pnpm install --lockfile-only`
// (the intake requires it to equal the package list exactly; it is display-only afterwards).
import { gunzipSync } from 'node:zlib';
import { classifyPackage, integrityOf, packageJsonOf, untar } from '@guling/core';
import { archiveBytes, ArchiveBuildError, checkDependencySpecs, satisfies, type BuiltPackage } from './archive.ts';

export interface RegistryRecord {
  name: string;
  version: string;
  integrity: string;
}

type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function parseSpec(spec: string): { name: string; version: string } {
  const at = spec.lastIndexOf('@');
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (at <= 0 || !NAME.test(name) || !EXACT.test(version)) throw new ArchiveBuildError(`pack needs an exact package spec name@x.y.z: ${spec}`);
  return { name, version };
}

const cmp = (a: string, b: string) => {
  const x = a.split(/[.-]/).map(Number);
  const y = b.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
};

/** Packs `spec` from `registry` into an ADR-0047 archive with its public registry records. */
export async function packFromRegistry(spec: string, o: { registry: string; fetch?: Fetch }): Promise<{ bytes: Buffer; sha256: string; records: RegistryRecord[]; registry: string }> {
  const f: Fetch = o.fetch ?? ((url) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) }));
  const base = o.registry.replace(/\/+$/, '');
  const meta = new Map<string, Record<string, unknown>>();
  const metadata = async (name: string) => {
    const hit = meta.get(name);
    if (hit !== undefined) return hit;
    const r = await f(`${base}/${name.replace('/', '%2f')}`);
    if (!r.ok) throw new ArchiveBuildError(`registry metadata of ${name}: HTTP ${r.status}`);
    const m = (await r.json()) as Record<string, unknown>;
    meta.set(name, m);
    return m;
  };
  const fetchPackage = async (name: string, version: string): Promise<BuiltPackage> => {
    const v = ((await metadata(name)).versions as Record<string, { dist?: { tarball?: string; integrity?: string } }> | undefined)?.[version];
    const dist = v?.dist;
    if (dist?.tarball === undefined || dist.integrity === undefined) throw new ArchiveBuildError(`${name}@${version}: no tarball or integrity in the registry`);
    const r = await f(dist.tarball);
    if (!r.ok) throw new ArchiveBuildError(`${name}@${version}: tarball HTTP ${r.status}`);
    const bytes = Buffer.from(await r.arrayBuffer());
    const integrity = integrityOf(bytes);
    if (integrity !== dist.integrity) throw new ArchiveBuildError(`${name}@${version}: tarball integrity differs from the registry's dist.integrity`);
    const manifest = packageJsonOf(bytes);
    if (manifest.name !== name || manifest.version !== version) throw new ArchiveBuildError(`${name}@${version}: package.json names another package`);
    const files = untar(gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 })).map((e) => ({ path: e.path.slice('package/'.length), data: e.data }));
    const content = { name, manifest, files };
    return { name, version, integrity, file: `${name.split('/').pop()}-${version}.tgz`, bytes, manifest, hasInstallScript: classifyPackage(content).hasInstallScript, content };
  };
  const pick = async (name: string, range: string) => {
    const versions = Object.keys(((await metadata(name)).versions as Record<string, unknown> | undefined) ?? {}).filter((x) => EXACT.test(x) && !x.includes('-'));
    const ok = versions.filter((x) => satisfies(x, range)).toSorted(cmp);
    const chosen = ok.at(-1);
    if (chosen === undefined) throw new ArchiveBuildError(`${name}@${range}: no registry version satisfies the range`);
    return chosen;
  };
  const root = parseSpec(spec);
  const rootPkg = await fetchPackage(root.name, root.version);
  const seen = new Map<string, BuiltPackage>();
  const visit = async (p: BuiltPackage) => {
    checkDependencySpecs(p);
    for (const field of ['dependencies', 'optionalDependencies'] as const) {
      for (const [dep, range] of Object.entries((p.manifest[field] as Record<string, string> | undefined) ?? {})) {
        const version = await pick(dep, range);
        const key = `${dep}@${version}`;
        if (seen.has(key)) continue;
        const d = await fetchPackage(dep, version);
        seen.set(key, d);
        await visit(d);
      }
    }
  };
  await visit(rootPkg);
  const deps = [...seen.values()].toSorted((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
  const { bytes, sha256 } = archiveBytes(rootPkg, deps);
  const records = [rootPkg, ...deps].map((p) => ({ name: p.name, version: p.version, integrity: p.integrity }));
  return { bytes, sha256, records, registry: base };
}
