// Spec 041 (extracted from tools/plugin-fixtures, spec 040 design 10): deterministic ADR-0047 archives — package
// tarballs (`package/<path>`, sorted, mtime 0, fixed gzip header), the base-name and dependency-spec rules, the closure
// inside a package set and the canonical archive (`archive.json` + `packages/<file>`). Pure Node, no registry access.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { classifyPackage, gzipFixed, integrityOf, isRegistrySpec, sha256Hex, tar, type PackageContent } from '@guling/core';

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

export class ArchiveBuildError extends Error {}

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
    const re = new RegExp(`^${p.split('**').map((s) => s.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}(/.*)?$`);
    return re;
  });
  return files.filter((f) => always(f) || res.some((re) => re.test(f)));
}

/** Deterministic package tarball (`package/<path>`, sorted, mtime 0, mode 0644, fixed gzip header). */
export function packDir(dir: string): BuiltPackage {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
  const name = String(manifest.name ?? '');
  const version = String(manifest.version ?? '');
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new ArchiveBuildError(`invalid package name or version in ${dir}`);
  const files = selected(walk(dir), manifest);
  const entries = files.map((f) => ({ path: `package/${f}`, data: readFileSync(join(dir, f)) }));
  const bytes = gzipFixed(tar(entries));
  const content: PackageContent = { name, manifest, files: files.map((f) => ({ path: f, data: readFileSync(join(dir, f)) })) };
  const c = classifyPackage(content);
  return { name, version, integrity: integrityOf(bytes), file: `${name.split('/').pop()}-${version}.tgz`, bytes, manifest, hasInstallScript: c.hasInstallScript, content };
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
    if (deps === null || typeof deps !== 'object') throw new ArchiveBuildError(`${p.name}: ${field} is not an object`);
    for (const [dep, spec] of Object.entries(deps)) if (!isRegistrySpec(spec)) throw new ArchiveBuildError(`${p.name}: non-registry dependency spec ${dep}@${String(spec)}`);
  }
}

/** Exact, `^` and `~` ranges only (conservative semver; anything else is refused). */
export function satisfies(version: string, spec: string): boolean {
  const s = spec.trim();
  const v = version.split(/[.-]/).map(Number);
  const m = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (!m) throw new ArchiveBuildError(`fixture build supports only exact, ^ and ~ ranges: ${spec}`);
  const [, op, a, b, c] = m;
  const want = [Number(a), Number(b), Number(c)];
  if (op === '') return version === `${a}.${b}.${c}`;
  const cmp = v[0]! !== want[0]! ? v[0]! - want[0]! : v[1]! !== want[1]! ? v[1]! - want[1]! : v[2]! - want[2]!;
  if (cmp < 0) return false;
  return op === '^' ? v[0] === want[0] : v[0] === want[0] && v[1] === want[1];
}

/** Dependency closure of a root inside the fixture package set (no registry). */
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
    if (seen.has(k) && seen.get(k) !== p.integrity) throw new ArchiveBuildError(`${k} has two integrity values`);
    seen.set(k, p.integrity);
  }
  const doc = { format: 1 as const, root: `${root.name}@${root.version}`, packages: all.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file })), bundled: classifyPackage(root.content).bundled, lockfile: lockfileOf(root, deps) };
  const bytes = tar([{ path: 'archive.json', data: Buffer.from(JSON.stringify(doc)) }, ...all.map((p) => ({ path: `packages/${p.file}`, data: p.bytes }))]);
  return { bytes, sha256: sha256Hex(bytes), doc };
}
