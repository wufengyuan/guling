// Spec 040 design 10: deterministic build of the synthetic DSH plugin fixtures into ADR-0047 archives, the committed
// manifest and the per-profile artifact directories. Pure Node; no registry access (every dependency is a fixture too).
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { classifyArchiveFiles, classifyPackage, isStaticallyLoadable } from '@guling/core';
import type { CompositionPolicy, KernelRow } from '@guling/kernel-port';
import { archiveBytes, closure, packDir, type BuiltPackage } from '@guling/plugin-archive';
import { integrityOf as integrity, readArchive as readArchiveCore, sha256Hex } from './tar.ts';

export const REPO = resolve(import.meta.dirname, '../../..');
export const FIXTURES_DIR = join(REPO, 'e2e/fixtures/dsh-plugins');
export const MANIFEST_PATH = join(FIXTURES_DIR, 'manifest.json');
export const OUT_DIR = join(REPO, 'deploy/compose/.generated/plugin-fixtures');
/** Fixtures that only the isolation profile gets (spec 040 AC20). */
export const ISOLATION_ONLY = new Set(['redteam-bundle', 'redteam-kernel-row']);

export const sha256 = sha256Hex;
export const integrityOf = integrity;

export interface ManifestPackage {
  name: string;
  version: string;
  integrity: string;
  file: string;
  hasInstallScript: boolean;
  /** Spec 050: statically loadable (the classifier's `isStaticallyLoadable`, as the intake report records it). */
  loadable: boolean;
  /** Spec 050: the package's own `bundledDependencies` names (kernel-scope check at every verify). */
  bundled: string[];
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

/** Build errors are the archive tool's (spec 041: the fixture build calls tools/plugin-archive). */
export { ArchiveBuildError as FixtureBuildError, checkDependencySpecs, checkFileName, closure, packDir, type BuiltPackage } from '@guling/plugin-archive';

export interface BuiltArchive {
  fixture: string;
  bytes: Buffer;
  sha256: string;
  root: BuiltPackage;
  packages: BuiltPackage[];
  entry: Omit<ManifestFixture, 'referenceRows'>;
}

/** Canonical archive (tools/plugin-archive) plus the fixture's manifest entry (static classification, profiles). */
export function buildArchive(fixture: string, root: BuiltPackage, deps: BuiltPackage[]): BuiltArchive {
  const all = [root, ...deps];
  const { bytes, sha256: sha, doc } = archiveBytes(root, deps);
  const cls = classifyArchiveFiles(all.map((p) => p.content));
  return {
    fixture,
    bytes,
    sha256: sha,
    root,
    packages: all,
    entry: {
      sha256: sha,
      root: { name: root.name, version: root.version },
      packages: all.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file, hasInstallScript: p.hasInstallScript, loadable: isStaticallyLoadable(p.content.manifest, p.content.files), bundled: classifyPackage(p.content).bundled.filter((b) => b !== '*') })),
      bundled: doc.bundled,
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
  if (m.format !== 1 || m.fixtures === null || typeof m.fixtures !== 'object') throw new Error('manifest format');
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
