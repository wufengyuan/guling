// Deterministic ADR-0047 archives (spec 043 T006; moved from tools/plugin-archive, spec 041): package tarballs
// (`package/<path>`, sorted, mtime 0, fixed gzip header), the base-name and dependency-spec rules, the closure inside a
// package set or resolved from a registry (exact, `^` and `~` ranges only, every package checked against `dist.integrity`)
// and the canonical archive (`archive.json` + `packages/<file>`). Pure Node apart from `./archive.ts` and `./classify.ts`:
// the authoring packing sandbox imports a copy of this file next to them (`/opt/guling/core/dsh-plugins/`). Never used by
// host-side code (docs-gate check 9).
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { gzipFixed, integrityOf, packageJsonOf, sha256Hex, tar, untar } from './archive.ts';
import { classifyPackage, isRegistrySpec, type PackageContent } from './classify.ts';

export interface BuiltPackage {
  name: string;
  version: string;
  integrity: string;
  /** `<base>-<version>.tgz` (base name = package name, ADR-0047 note). */
  file: string;
  bytes: Buffer;
  manifest: Record<string, unknown>;
  hasInstallScript: boolean;
  content: PackageContent;
}

/** A build refusal; `code` and `items` (names or paths, never contents) when the caller reports them. */
export class ArchiveBuildError extends Error {
  readonly code: string | undefined;
  readonly items: readonly string[];
  constructor(message: string, code?: string, items: readonly string[] = []) {
    super(message);
    this.name = 'ArchiveBuildError';
    this.code = code;
    this.items = items;
  }
}

export const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
export const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).toSorted()) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new ArchiveBuildError(`symbolic link in fixture: ${relative(base, p)}`);
    if (st.isDirectory()) {
      if (name !== 'node_modules') out.push(...walk(p, base));
    } else if (st.isFile()) out.push(relative(base, p));
    else throw new ArchiveBuildError(`special file in fixture: ${relative(base, p)}`);
  }
  return out;
}

/** npm `files` semantics, reduced to what the fixtures use: directories, exact files, `*` and `**` globs. */
const always = (f: string) => f === 'package.json' || /^(README|LICENSE|LICENCE)(\.|$)/i.test(f);

function selected(files: string[], manifest: Record<string, unknown>): string[] {
  const list = manifest.files;
  if (!Array.isArray(list)) return files;
  const res = list.map((pat: unknown) => {
    const p = String(pat).replace(/^\.\//, '').replace(/\/$/, '');
    return new RegExp(`^${p.split('**').map((s) => s.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}(/.*)?$`);
  });
  return files.filter((f) => always(f) || res.some((re) => re.test(f)));
}

/**
 * Deterministic package tarball of a file list (`package/<path>`, mtime 0, mode 0644, fixed gzip header), in the caller's
 * order — a depth-first walk with the names of each directory sorted (`packDir`, the packing sandbox). The caller has
 * already chosen and read the files; `manifest` is the parsed `package.json`.
 */
export function packFiles(manifest: Record<string, unknown>, files: readonly { path: string; data: Buffer }[]): BuiltPackage {
  const name = String(manifest.name ?? '');
  const version = String(manifest.version ?? '');
  if (!PACKAGE_NAME.test(name) || !EXACT_VERSION.test(version)) throw new ArchiveBuildError('invalid package name or version', 'pack-manifest-invalid');
  const sorted = [...files];
  const bytes = gzipFixed(tar(sorted.map((f) => ({ path: `package/${f.path}`, data: f.data }))));
  const content: PackageContent = { name, manifest, files: sorted.map((f) => ({ path: f.path, data: f.data })) };
  const c = classifyPackage(content);
  return { name, version, integrity: integrityOf(bytes), file: `${name.split('/').pop()}-${version}.tgz`, bytes, manifest, hasInstallScript: c.hasInstallScript, content };
}

/** A fixture directory (tools only: the repository's own synthetic fixtures; never a workspace). */
export function packDir(dir: string): BuiltPackage {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
  const name = String(manifest.name ?? '');
  const version = String(manifest.version ?? '');
  if (!PACKAGE_NAME.test(name) || !EXACT_VERSION.test(version)) throw new ArchiveBuildError(`invalid package name or version in ${dir}`);
  return packFiles(manifest, selected(walk(dir), manifest).map((f) => ({ path: f, data: readFileSync(join(dir, f)) })));
}

/** The base name of a package file must equal the package name (ADR-0047 note; the relay and the package source check it too). */
export function checkFileName(name: string, version: string, file: string): void {
  if (file !== `${name.split('/').pop()}-${version}.tgz`) throw new ArchiveBuildError(`package file base name differs from the package name: ${file} (${name})`);
}

const DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** Every dependency spec in the closure must be registry form (spec 040 design 5.3 premise 2). */
export function checkDependencySpecs(p: { name: string; manifest: Record<string, unknown> }): void {
  for (const field of DEP_FIELDS) {
    const deps = p.manifest[field];
    if (deps === undefined) continue;
    if (deps === null || typeof deps !== 'object') throw new ArchiveBuildError(`${p.name}: ${field} is not an object`, 'non-registry-spec', [p.name]);
    for (const [dep, spec] of Object.entries(deps)) if (!isRegistrySpec(spec)) throw new ArchiveBuildError(`${p.name}: non-registry dependency spec ${dep}@${String(spec)}`, 'non-registry-spec', [`${dep}@${String(spec).slice(0, 200)}`]);
  }
}

/** Exact, `^` and `~` ranges only (conservative semver; anything else is refused). */
export function satisfies(version: string, spec: string): boolean {
  const s = spec.trim();
  const v = version.split(/[.-]/).map(Number);
  const m = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (!m) throw new ArchiveBuildError(`only exact, ^ and ~ ranges are supported: ${spec}`, 'unsupported-range', [spec.slice(0, 200)]);
  const [, op, a, b, c] = m;
  const want = [Number(a), Number(b), Number(c)];
  if (op === '') return version === `${a}.${b}.${c}`;
  const cmp = v[0]! !== want[0]! ? v[0]! - want[0]! : v[1]! !== want[1]! ? v[1]! - want[1]! : v[2]! - want[2]!;
  if (cmp < 0) return false;
  return op === '^' ? v[0] === want[0] : v[0] === want[0] && v[1] === want[1];
}

/** Dependency closure of a root inside a known package set (no registry). */
export function closure(root: BuiltPackage, pool: Map<string, BuiltPackage>): BuiltPackage[] {
  const seen = new Map<string, BuiltPackage>();
  const visit = (p: BuiltPackage) => {
    checkDependencySpecs(p);
    for (const field of ['dependencies', 'optionalDependencies'] as const) {
      for (const [dep, spec] of Object.entries((p.manifest[field] as Record<string, string> | undefined) ?? {})) {
        const d = pool.get(dep);
        if (d === undefined || !satisfies(d.version, spec)) throw new ArchiveBuildError(`${p.name}: dependency ${dep}@${spec} is not among the fixtures`);
        const key = `${d.name}@${d.version}`;
        if (!seen.has(key)) {
          seen.set(key, d);
          visit(d);
        }
      }
    }
  };
  visit(root);
  return [...seen.values()].toSorted((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

export type RegistryFetch = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; arrayBuffer(): Promise<ArrayBuffer> }>;

const semverCmp = (a: string, b: string) => {
  const x = a.split(/[.-]/).map(Number);
  const y = b.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
};

/**
 * Registry access of the closure resolution: package metadata and tarballs, each tarball checked against the registry's
 * `dist.integrity`, its `package.json` naming exactly the requested package.
 */
export function registryClient(o: { registry: string; fetch: RegistryFetch }) {
  const base = o.registry.replace(/\/+$/, '');
  const meta = new Map<string, Record<string, unknown> | null>();
  const metadata = async (name: string): Promise<Record<string, unknown> | null> => {
    if (meta.has(name)) return meta.get(name)!;
    const r = await o.fetch(`${base}/${name.replace('/', '%2f')}`);
    if (r.status === 404) {
      meta.set(name, null);
      return null;
    }
    if (!r.ok) throw new ArchiveBuildError(`registry metadata of ${name}: HTTP ${r.status}`, 'pack-failed');
    const m = (await r.json()) as Record<string, unknown>;
    meta.set(name, m);
    return m;
  };
  const fetchPackage = async (name: string, version: string): Promise<BuiltPackage> => {
    const v = ((await metadata(name))?.versions as Record<string, { dist?: { tarball?: string; integrity?: string } }> | undefined)?.[version];
    const dist = v?.dist;
    if (dist?.tarball === undefined || dist.integrity === undefined) throw new ArchiveBuildError(`${name}@${version}: no tarball or integrity in the registry`, 'pack-dependency-unavailable', [`${name}@${version}`]);
    const r = await o.fetch(dist.tarball);
    if (!r.ok) throw new ArchiveBuildError(`${name}@${version}: tarball HTTP ${r.status}`, 'pack-dependency-unavailable', [`${name}@${version}`]);
    const bytes = Buffer.from(await r.arrayBuffer());
    const integrity = integrityOf(bytes);
    if (integrity !== dist.integrity) throw new ArchiveBuildError(`${name}@${version}: tarball integrity differs from the registry's dist.integrity`, 'pack-failed', [`${name}@${version}`]);
    const manifest = packageJsonOf(bytes);
    if (manifest.name !== name || manifest.version !== version) throw new ArchiveBuildError(`${name}@${version}: package.json names another package`, 'pack-failed', [`${name}@${version}`]);
    const files = untar(gunzipSync(bytes, { maxOutputLength: 64 * 1024 * 1024 })).map((e) => ({ path: e.path.slice('package/'.length), data: e.data }));
    const content = { name, manifest, files };
    return { name, version, integrity, file: `${name.split('/').pop()}-${version}.tgz`, bytes, manifest, hasInstallScript: classifyPackage(content).hasInstallScript, content };
  };
  /** The highest non-prerelease registry version satisfying `range`, or undefined. */
  const pick = async (name: string, range: string): Promise<string | undefined> => {
    const versions = Object.keys(((await metadata(name))?.versions as Record<string, unknown> | undefined) ?? {}).filter((x) => EXACT_VERSION.test(x) && !x.includes('-'));
    return versions.filter((x) => satisfies(x, range)).toSorted(semverCmp).at(-1);
  };
  return { fetchPackage, pick };
}

/**
 * Transitive `dependencies` / `optionalDependencies` of `root` from a registry (exact, `^`, `~`; the highest satisfying
 * version). Every unavailable dependency is collected and reported together (`pack-dependency-unavailable`, `name@range`);
 * with `checkPeers` every `peerDependencies` entry must be satisfied by another package of the closure
 * (`pack-peer-unsatisfied`). `devDependencies` are never resolved.
 */
export async function resolveClosure(root: BuiltPackage, o: { registry: string; fetch: RegistryFetch; checkPeers?: boolean; maxPackages?: number }): Promise<BuiltPackage[]> {
  const client = registryClient(o);
  const seen = new Map<string, BuiltPackage>();
  const missing = new Set<string>();
  const max = o.maxPackages ?? 2000;
  const visit = async (p: BuiltPackage): Promise<void> => {
    checkDependencySpecs(p);
    for (const field of ['dependencies', 'optionalDependencies'] as const) {
      for (const [dep, range] of Object.entries((p.manifest[field] as Record<string, string> | undefined) ?? {})) {
        const version = await client.pick(dep, range);
        if (version === undefined) {
          missing.add(`${dep}@${range}`);
          continue;
        }
        const key = `${dep}@${version}`;
        if (seen.has(key)) continue;
        if (seen.size >= max) throw new ArchiveBuildError('dependency closure too large', 'pack-too-large');
        const d = await client.fetchPackage(dep, version);
        seen.set(key, d);
        await visit(d);
      }
    }
  };
  await visit(root);
  if (missing.size > 0) throw new ArchiveBuildError('dependencies unavailable', 'pack-dependency-unavailable', [...missing].toSorted());
  const deps = [...seen.values()].toSorted((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
  if (o.checkPeers === true) {
    const all = [root, ...deps];
    const unmet: string[] = [];
    for (const p of all) {
      for (const [peer, range] of Object.entries((p.manifest.peerDependencies as Record<string, string> | undefined) ?? {})) {
        const ok = all.some((x) => x !== p && x.name === peer && satisfies(x.version, range));
        if (!ok) unmet.push(`${peer}@${range}`);
      }
    }
    if (unmet.length > 0) throw new ArchiveBuildError('peer dependencies unsatisfied', 'pack-peer-unsatisfied', [...new Set(unmet)].toSorted());
  }
  return deps;
}

/** The archive's lock-file record of the closure (ADR-0047 "归档锁文件"; the intake checks it equals `packages[]`). */
export function lockfileOf(root: BuiltPackage, deps: readonly BuiltPackage[]): string {
  const lines = ['lockfileVersion: guling-fixture-1', `root: '${root.name}@${root.version}'`, 'packages:'];
  for (const p of [root, ...deps]) lines.push(`  '${p.name}@${p.version}':`, `    integrity: ${p.integrity}`);
  return `${lines.join('\n')}\n`;
}

/** Canonical archive bytes of a root and its dependencies (two integrity values for one name@version are refused). */
export function archiveBytes(root: BuiltPackage, deps: readonly BuiltPackage[]): { bytes: Buffer; sha256: string; doc: { format: 1; root: string; packages: { name: string; version: string; integrity: string; file: string }[]; bundled: string[]; lockfile: string } } {
  const all = [root, ...deps];
  for (const p of all) checkFileName(p.name, p.version, p.file);
  const seen = new Map<string, string>();
  for (const p of all) {
    const k = `${p.name}@${p.version}`;
    if (seen.has(k) && seen.get(k) !== p.integrity) throw new ArchiveBuildError(`${k} has two integrity values`, 'pack-failed', [k]);
    seen.set(k, p.integrity);
  }
  const doc = { format: 1 as const, root: `${root.name}@${root.version}`, packages: all.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file })), bundled: classifyPackage(root.content).bundled, lockfile: lockfileOf(root, deps) };
  const bytes = tar([{ path: 'archive.json', data: Buffer.from(JSON.stringify(doc)) }, ...all.map((p) => ({ path: `packages/${p.file}`, data: p.bytes }))]);
  return { bytes, sha256: sha256Hex(bytes), doc };
}
