// Spec 040 design 10: deterministic build of the synthetic DSH plugin fixtures into ADR-0047 archives, the committed
// manifest and the per-profile artifact directories. Pure Node; no registry access (every dependency is a fixture too).
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { classifyArchiveFiles, classifyPackage, isRegistrySpec, type PackageContent } from '@guling/core';
import type { CompositionPolicy, KernelRow } from '@guling/kernel-port';
import { gzipFixed, integrityOf as integrity, readArchive as readArchiveCore, sha256Hex, tar } from './tar.ts';

export const REPO = resolve(import.meta.dirname, '../../..');
export const FIXTURES_DIR = join(REPO, 'e2e/fixtures/dsh-plugins');
export const MANIFEST_PATH = join(FIXTURES_DIR, 'manifest.json');
export const OUT_DIR = join(REPO, 'deploy/compose/.generated/plugin-fixtures');
/** Fixtures that only the isolation profile gets (spec 040 AC20). */
export const ISOLATION_ONLY = new Set(['redteam-bundle']);

export const sha256 = sha256Hex;
export const integrityOf = integrity;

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

export interface ManifestPackage {
  name: string;
  version: string;
  integrity: string;
  file: string;
  hasInstallScript: boolean;
}

export interface ManifestFixture {
  sha256: string;
  root: { name: string; version: string };
  packages: ManifestPackage[];
  bundled: string[];
  executableStatic: boolean;
  hasSkills: boolean;
  skills: { name: string; description: string }[];
  profiles: ('default' | 'isolation')[];
  /** Per kernel version and policy: the rows the archive adds or changes relative to the dialect's base rows. */
  referenceRows: Record<string, Partial<Record<CompositionPolicy, KernelRow[]>> & { prepareFails?: boolean }>;
}

export interface FixtureManifest {
  format: 1;
  fixtures: Record<string, ManifestFixture>;
}

export class FixtureBuildError extends Error {}

function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).toSorted()) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new FixtureBuildError(`symbolic link in fixture: ${relative(base, p)}`);
    if (st.isDirectory()) {
      if (name !== 'node_modules') out.push(...walk(p, base));
    } else if (st.isFile()) out.push(relative(base, p));
    else throw new FixtureBuildError(`special file in fixture: ${relative(base, p)}`);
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
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new FixtureBuildError(`invalid package name or version in ${dir}`);
  const files = selected(walk(dir), manifest);
  const entries = files.map((f) => ({ path: `package/${f}`, data: readFileSync(join(dir, f)) }));
  const bytes = gzipFixed(tar(entries));
  const content: PackageContent = { name, manifest, files: files.map((f) => ({ path: f, data: readFileSync(join(dir, f)) })) };
  const c = classifyPackage(content);
  return { name, version, integrity: integrityOf(bytes), file: `${name.split('/').pop()}-${version}.tgz`, bytes, manifest, hasInstallScript: c.hasInstallScript, content };
}

/** The base name of a package file must equal the package name (ADR-0047 note; the relay and the package source check it too). */
export function checkFileName(name: string, version: string, file: string): void {
  if (file !== `${name.split('/').pop()}-${version}.tgz`) throw new FixtureBuildError(`package file base name differs from the package name: ${file} (${name})`);
}

const DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** Every dependency spec in the closure must be registry form (spec 040 design 5.3 premise 2). */
export function checkDependencySpecs(p: { name: string; manifest: Record<string, unknown> }): void {
  for (const field of DEP_FIELDS) {
    const deps = p.manifest[field];
    if (deps === undefined) continue;
    if (deps === null || typeof deps !== 'object') throw new FixtureBuildError(`${p.name}: ${field} is not an object`);
    for (const [dep, spec] of Object.entries(deps)) if (!isRegistrySpec(spec)) throw new FixtureBuildError(`${p.name}: non-registry dependency spec ${dep}@${String(spec)}`);
  }
}

function satisfies(version: string, spec: string): boolean {
  const s = spec.trim();
  const v = version.split(/[.-]/).map(Number);
  const m = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (!m) throw new FixtureBuildError(`fixture build supports only exact, ^ and ~ ranges: ${spec}`);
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
        if (d === undefined || !satisfies(d.version, spec)) throw new FixtureBuildError(`${p.name}: dependency ${dep}@${spec} is not among the fixtures`);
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

/** A lock-file-like record of the closure (ADR-0047 "归档锁文件"; 9.2 fixtures need no pnpm run to produce it). */
function lockfile(root: BuiltPackage, deps: BuiltPackage[]): string {
  const lines = ['lockfileVersion: guling-fixture-1', `root: '${root.name}@${root.version}'`, 'packages:'];
  for (const p of [root, ...deps]) lines.push(`  '${p.name}@${p.version}':`, `    integrity: ${p.integrity}`);
  return `${lines.join('\n')}\n`;
}

export interface BuiltArchive {
  fixture: string;
  bytes: Buffer;
  sha256: string;
  root: BuiltPackage;
  packages: BuiltPackage[];
  entry: Omit<ManifestFixture, 'referenceRows'>;
}

/** Canonical archive: `archive.json` + `packages/<file>` as a plain ustar (ADR-0047 "插件归档"). */
export function buildArchive(fixture: string, root: BuiltPackage, deps: BuiltPackage[]): BuiltArchive {
  const all = [root, ...deps];
  for (const p of all) checkFileName(p.name, p.version, p.file);
  const conflicts = new Map<string, string>();
  for (const p of all) {
    const k = `${p.name}@${p.version}`;
    if (conflicts.has(k) && conflicts.get(k) !== p.integrity) throw new FixtureBuildError(`${k} has two integrity values`);
    conflicts.set(k, p.integrity);
  }
  const rootClass = classifyPackage(root.content);
  const cls = classifyArchiveFiles(all.map((p) => p.content));
  const doc = {
    format: 1,
    root: `${root.name}@${root.version}`,
    packages: all.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file })),
    bundled: rootClass.bundled,
    lockfile: lockfile(root, deps),
  };
  const bytes = tar([{ path: 'archive.json', data: Buffer.from(JSON.stringify(doc)) }, ...all.map((p) => ({ path: `packages/${p.file}`, data: p.bytes }))]);
  return {
    fixture,
    bytes,
    sha256: sha256(bytes),
    root,
    packages: all,
    entry: {
      sha256: sha256(bytes),
      root: { name: root.name, version: root.version },
      packages: all.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file, hasInstallScript: p.hasInstallScript })),
      bundled: rootClass.bundled,
      executableStatic: cls.executableStatic,
      hasSkills: cls.hasSkills,
      skills: cls.skills,
      profiles: ISOLATION_ONLY.has(fixture) ? ['isolation'] : ['default'],
    },
  };
}

/** Reads an archive back (package source and reference preparation). */
export const readArchive = readArchiveCore;

/** Builds every fixture under `dir` (each sub-directory with a package.json; `_deps/*` are dependencies only). */
export function buildAll(dir = FIXTURES_DIR): BuiltArchive[] {
  const pool = new Map<string, BuiltPackage>();
  const roots: [string, BuiltPackage][] = [];
  for (const name of readdirSync(dir).toSorted()) {
    const p = join(dir, name);
    if (!lstatSync(p).isDirectory()) continue;
    if (name === '_deps') {
      for (const d of readdirSync(p).toSorted()) {
        const pkg = packDir(join(p, d));
        pool.set(pkg.name, pkg);
      }
      continue;
    }
    if (!existsSync(join(p, 'package.json'))) continue;
    const pkg = packDir(p);
    pool.set(pkg.name, pkg);
    roots.push([name, pkg]);
  }
  return roots.map(([fixture, root]) => buildArchive(fixture, root, closure(root, pool)));
}

export function readManifest(path = MANIFEST_PATH): FixtureManifest {
  const m = JSON.parse(readFileSync(path, 'utf8')) as FixtureManifest;
  if (m.format !== 1 || m.fixtures === null || typeof m.fixtures !== 'object') throw new FixtureBuildError('manifest format');
  return m;
}

/** Differences between built archives and the committed manifest (reference rows are compared only for presence). */
export function compare(built: BuiltArchive[], manifest: FixtureManifest): string[] {
  const problems: string[] = [];
  const names = new Set([...built.map((b) => b.fixture), ...Object.keys(manifest.fixtures)]);
  for (const name of [...names].toSorted()) {
    const b = built.find((x) => x.fixture === name);
    const m = manifest.fixtures[name];
    if (!b) problems.push(`${name}: in the manifest but not among the fixture sources`);
    else if (!m) problems.push(`${name}: not in the manifest (run pnpm plugin-fixtures:build --write)`);
    else {
      const { referenceRows: _r, ...rest } = m;
      if (JSON.stringify(rest) !== JSON.stringify(b.entry)) problems.push(`${name}: archive or metadata differs from the manifest`);
    }
  }
  return problems;
}

/** Writes the archives into the per-profile artifact directories (`default/` never holds isolation-only fixtures). */
export function writeArtifacts(built: BuiltArchive[], manifest: FixtureManifest, out = OUT_DIR): void {
  for (const profile of ['default', 'isolation'] as const) {
    const dir = join(out, profile);
    mkdirSync(dir, { recursive: true });
    const included = built.filter((b) => b.entry.profiles.includes(profile) || profile === 'isolation');
    for (const b of included) writeFileSync(join(dir, `${b.sha256}.archive`), b.bytes);
    const sub: FixtureManifest = { format: 1, fixtures: Object.fromEntries(included.map((b) => [b.fixture, manifest.fixtures[b.fixture]!])) };
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(sub, null, 2)}\n`);
  }
}
