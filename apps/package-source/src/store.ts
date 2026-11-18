// ArchiveStore port and the 9.2 fixture store (spec 040 design 5.1). 9.3 adds a database store behind the same port.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { integrityOf, packageJsonOf, readArchive, sha256Hex } from '@guling/core';

export interface StoredPackage {
  name: string;
  version: string;
  integrity: string;
  file: string;
  manifest: Record<string, unknown>;
}

export interface ArchiveStore {
  /** The archive's packages, or undefined when the store does not have it. */
  get(sha256: string): StoredPackage[] | undefined;
  visibleTo(tenantId: string, sha256: string): boolean;
  /** Raw package file bytes (the caller re-checks the integrity before serving). */
  packageFile(sha256: string, name: string, version: string): Buffer | undefined;
}

export class FixtureStoreError extends Error {}

interface FixtureManifestShape {
  format: 1;
  fixtures: Record<string, { sha256: string; packages: { name: string; version: string; integrity: string; file: string }[]; profiles: string[] }>;
}

/**
 * Archives from `pnpm plugin-fixtures:build` (read-only directory), checked at start against the repository manifest:
 * every listed archive's SHA-256 and every package's integrity value. Anything unparsable or different refuses to start.
 * Fixtures are visible to every tenant (synthetic, development only, spec 040 AC20).
 */
export class FixtureArchiveStore implements ArchiveStore {
  private readonly archives = new Map<string, { packages: StoredPackage[]; files: Map<string, Buffer> }>();

  constructor(dir: string, manifestText: string, profile: 'default' | 'isolation') {
    let manifest: FixtureManifestShape;
    try {
      manifest = JSON.parse(manifestText) as FixtureManifestShape;
    } catch {
      throw new FixtureStoreError('fixture manifest cannot be parsed');
    }
    if (manifest?.format !== 1 || manifest.fixtures === null || typeof manifest.fixtures !== 'object') throw new FixtureStoreError('fixture manifest format');
    for (const [name, f] of Object.entries(manifest.fixtures)) {
      if (!Array.isArray(f.profiles) || (!f.profiles.includes(profile) && profile !== 'isolation')) continue;
      if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw new FixtureStoreError(`${name}: invalid sha256`);
      const path = join(dir, `${f.sha256}.archive`);
      if (!existsSync(path)) throw new FixtureStoreError(`${name}: archive missing`);
      const bytes = readFileSync(path);
      if (sha256Hex(bytes) !== f.sha256) throw new FixtureStoreError(`${name}: archive sha256 differs from the manifest`);
      let read: ReturnType<typeof readArchive>;
      try {
        read = readArchive(bytes);
      } catch (error) {
        throw new FixtureStoreError(`${name}: ${(error as Error).message}`);
      }
      if (JSON.stringify(read.doc.packages) !== JSON.stringify(f.packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file })))) throw new FixtureStoreError(`${name}: archive packages differ from the manifest`);
      const packages: StoredPackage[] = [];
      for (const p of read.doc.packages) {
        const data = read.files.get(`packages/${p.file}`)!;
        if (integrityOf(data) !== p.integrity) throw new FixtureStoreError(`${name}: integrity of ${p.name}@${p.version} differs`);
        if (p.file !== `${p.name.split('/').pop()}-${p.version}.tgz`) throw new FixtureStoreError(`${name}: package file base name differs from ${p.name}`);
        packages.push({ ...p, manifest: packageJsonOf(data) });
      }
      this.archives.set(f.sha256, { packages, files: read.files });
    }
  }

  get(sha256: string): StoredPackage[] | undefined {
    return this.archives.get(sha256)?.packages;
  }

  visibleTo(_tenantId: string, sha256: string): boolean {
    return this.archives.has(sha256);
  }

  packageFile(sha256: string, name: string, version: string): Buffer | undefined {
    const a = this.archives.get(sha256);
    const p = a?.packages.find((x) => x.name === name && x.version === version);
    return p === undefined ? undefined : a!.files.get(`packages/${p.file}`);
  }

  size(): number {
    return this.archives.size;
  }
}
