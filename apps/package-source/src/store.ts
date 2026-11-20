// ArchiveStore port (spec 040 design 5.1; asynchronous with a view context since spec 041 AC17): the fixture store of 9.2,
// the database store of 9.3 (`pkgsrc_*` definer functions) and their composition for the development compose.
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

/** The request's authorisation (step 2 of the handler): the database derives tenant and view from these. */
export interface ViewContext {
  tenantId: string;
  instanceId: string;
  hostId: string;
  generation: number;
}

export interface ArchiveStore {
  /** The archive's packages, or undefined when the store does not have it. */
  get(ctx: ViewContext, sha256: string): Promise<StoredPackage[] | undefined>;
  visibleTo(ctx: ViewContext, sha256: string): Promise<boolean>;
  /** Raw package file bytes (the caller re-checks the integrity before serving). */
  packageFile(ctx: ViewContext, sha256: string, name: string, version: string): Promise<Buffer | undefined>;
}

export class FixtureStoreError extends Error {}

interface FixtureManifestShape {
  format: 1;
  fixtures: Record<string, { sha256: string; packages: { name: string; version: string; integrity: string; file: string }[]; profiles: string[] }>;
}

/**
 * Archives from `pnpm plugin-fixtures:build` (read-only directory), checked at start against the repository manifest:
 * every listed archive's SHA-256 and every package's integrity value. Anything unparsable or different refuses to start.
 * Fixtures are visible to every tenant (synthetic, development only, spec 040 AC20). The view context is not used.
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

  async get(_ctx: ViewContext, sha256: string): Promise<StoredPackage[] | undefined> {
    return this.archives.get(sha256)?.packages;
  }

  async visibleTo(_ctx: ViewContext, sha256: string): Promise<boolean> {
    return this.archives.has(sha256);
  }

  async packageFile(_ctx: ViewContext, sha256: string, name: string, version: string): Promise<Buffer | undefined> {
    const a = this.archives.get(sha256);
    const p = a?.packages.find((x) => x.name === name && x.version === version);
    return p === undefined ? undefined : a!.files.get(`packages/${p.file}`);
  }

  size(): number {
    return this.archives.size;
  }
}

/** `@guling/db` PgPkgArchiveSource (structural: the package source does not depend on its class). */
export interface ArchiveSource {
  index(instanceId: string, hostId: string, generation: number, sha256: string): Promise<{ tenantId: string; visible: boolean; packages: unknown; archiveBytes: number | null } | undefined>;
  chunk(instanceId: string, hostId: string, generation: number, sha256: string, seq: number): Promise<{ tenantId: string; data: Buffer } | undefined>;
}

export class StoreContextError extends Error {}
const HEX64 = /^[0-9a-f]{64}$/;
const CHUNK = 1024 * 1024;

interface IndexedPackage extends StoredPackage {
  offset: number;
  length: number;
}

/**
 * Database archive store (spec 041 AC17): the index (packages with offsets into the archive) and the 1 MiB chunks come
 * only from `pkgsrc_*`, which derive tenant and view from the preparation record and check visibility (revocation lists
 * included) on every call. A missing context field, a malformed hash or a tenant other than the context's throws (503).
 * Only chunk bytes are cached (content-addressed, immutable), never visibility.
 */
export class PgArchiveStore implements ArchiveStore {
  private readonly source: ArchiveSource;
  private readonly cache = new Map<string, Buffer>();
  private cacheBytes = 0;
  private readonly cacheMax: number;

  constructor(source: ArchiveSource, o: { cacheMiB?: number } = {}) {
    this.source = source;
    this.cacheMax = (o.cacheMiB ?? 256) * 1024 * 1024;
  }

  private check(ctx: ViewContext, sha256: string): void {
    if (ctx === undefined || ctx === null || typeof ctx.tenantId !== 'string' || ctx.tenantId === '' || typeof ctx.instanceId !== 'string' || ctx.instanceId === '' || typeof ctx.hostId !== 'string' || ctx.hostId === '' || !Number.isSafeInteger(ctx.generation) || ctx.generation < 1) throw new StoreContextError('view context missing');
    if (!HEX64.test(sha256)) throw new StoreContextError('archive hash must be 64 lowercase hex digits');
  }

  private async index(ctx: ViewContext, sha256: string) {
    this.check(ctx, sha256);
    const r = await this.source.index(ctx.instanceId, ctx.hostId, ctx.generation, sha256);
    if (r !== undefined && r.tenantId !== ctx.tenantId) throw new StoreContextError('tenant differs from the authorised view');
    return r;
  }

  async get(ctx: ViewContext, sha256: string): Promise<StoredPackage[] | undefined> {
    const r = await this.index(ctx, sha256);
    if (r === undefined || !r.visible || !Array.isArray(r.packages)) return undefined;
    return (r.packages as IndexedPackage[]).map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file, manifest: manifestOf(p) }));
  }

  async visibleTo(ctx: ViewContext, sha256: string): Promise<boolean> {
    const r = await this.index(ctx, sha256);
    return r !== undefined && r.visible;
  }

  /** Whether the database has this archive in the authorised view at all (visible or not). */
  async known(ctx: ViewContext, sha256: string): Promise<boolean> {
    return (await this.index(ctx, sha256)) !== undefined;
  }

  async packageFile(ctx: ViewContext, sha256: string, name: string, version: string): Promise<Buffer | undefined> {
    const r = await this.index(ctx, sha256);
    if (r === undefined || !r.visible || !Array.isArray(r.packages)) return undefined;
    const p = (r.packages as IndexedPackage[]).find((x) => x.name === name && x.version === version);
    if (p === undefined || !Number.isSafeInteger(p.offset) || !Number.isSafeInteger(p.length) || p.offset < 0 || p.length < 0) return undefined;
    const parts: Buffer[] = [];
    for (let seq = Math.floor(p.offset / CHUNK); seq * CHUNK < p.offset + p.length; seq++) {
      const key = `${sha256}:${seq}`;
      let data = this.cache.get(key);
      if (data === undefined) {
        const c = await this.source.chunk(ctx.instanceId, ctx.hostId, ctx.generation, sha256, seq);
        if (c === undefined) return undefined;
        if (c.tenantId !== ctx.tenantId) throw new StoreContextError('tenant differs from the authorised view');
        data = c.data;
        this.remember(key, data);
      }
      parts.push(data);
    }
    const all = Buffer.concat(parts);
    const start = p.offset - Math.floor(p.offset / CHUNK) * CHUNK;
    return all.subarray(start, start + p.length);
  }

  private remember(key: string, data: Buffer): void {
    if (data.length > this.cacheMax) return;
    while (this.cacheBytes + data.length > this.cacheMax && this.cache.size > 0) {
      const [k, v] = this.cache.entries().next().value as [string, Buffer];
      this.cache.delete(k);
      this.cacheBytes -= v.length;
    }
    this.cache.set(key, data);
    this.cacheBytes += data.length;
  }
}

/** The registry metadata of a stored package: the dependency fields and `engines` recorded at intake (verified report). */
function manifestOf(p: IndexedPackage): Record<string, unknown> {
  const d = (p as { dependencies?: Record<string, Record<string, string>> }).dependencies ?? {};
  const engines = (p as { engines?: Record<string, string> }).engines;
  return { ...d, ...(engines !== undefined ? { engines } : {}) };
}

/**
 * `db+fixtures` (development compose): an archive the database knows (visible or not) is decided by the database alone;
 * only a hash the database does not know falls through to the fixtures.
 */
export class CompositeArchiveStore implements ArchiveStore {
  private readonly db: PgArchiveStore;
  private readonly fixtures: ArchiveStore;
  constructor(db: PgArchiveStore, fixtures: ArchiveStore) {
    this.db = db;
    this.fixtures = fixtures;
  }
  async get(ctx: ViewContext, sha256: string): Promise<StoredPackage[] | undefined> {
    return (await this.db.known(ctx, sha256)) ? this.db.get(ctx, sha256) : this.fixtures.get(ctx, sha256);
  }
  async visibleTo(ctx: ViewContext, sha256: string): Promise<boolean> {
    return (await this.db.known(ctx, sha256)) ? this.db.visibleTo(ctx, sha256) : this.fixtures.visibleTo(ctx, sha256);
  }
  async packageFile(ctx: ViewContext, sha256: string, name: string, version: string): Promise<Buffer | undefined> {
    return (await this.db.known(ctx, sha256)) ? this.db.packageFile(ctx, sha256, name, version) : this.fixtures.packageFile(ctx, sha256, name, version);
  }
}

// ── Spec 043 AC5: the author view (`vk: author`) ──────────────────────────────────────────────────────────────────

/** `@guling/db` PgPkgArchiveSource, author-view part (structural). */
export interface AuthorSource {
  author(instanceId: string, hostId: string): Promise<{ tenantId: string; memberId: string } | undefined>;
  authorVersions(instanceId: string, hostId: string, name: string): Promise<{ tenantId: string; sha256: string; package: Record<string, unknown> }[]>;
  authorChunk(instanceId: string, hostId: string, sha256: string, seq: number): Promise<{ tenantId: string; data: Buffer } | undefined>;
}

export interface AuthorContext {
  tenantId: string;
  instanceId: string;
  hostId: string;
}

/**
 * The author view of an authoring instance (spec 043 AC5): the database computes it on every call (published visible
 * archives ∪ the member's own pending-review archives, revocation lists included); nothing about visibility is cached,
 * only immutable chunk bytes. A tenant other than the context's throws (503). The fixture store contributes nothing.
 */
export class AuthorArchiveStore {
  private readonly source: AuthorSource;
  private readonly cache = new Map<string, Buffer>();
  private cacheBytes = 0;
  private readonly cacheMax: number;
  constructor(source: AuthorSource, o: { cacheMiB?: number } = {}) {
    this.source = source;
    this.cacheMax = (o.cacheMiB ?? 64) * 1024 * 1024;
  }

  async authorise(instanceId: string, hostId: string): Promise<{ tenantId: string; memberId: string } | undefined> {
    return this.source.author(instanceId, hostId);
  }

  /** Every stored package of `name` in the view, with the archive it comes from. */
  async packages(ctx: AuthorContext, name: string): Promise<{ sha256: string; p: StoredPackage & { offset: number; length: number } }[]> {
    const rows = await this.source.authorVersions(ctx.instanceId, ctx.hostId, name);
    const out: { sha256: string; p: StoredPackage & { offset: number; length: number } }[] = [];
    for (const r of rows) {
      if (r.tenantId !== ctx.tenantId) throw new StoreContextError('tenant differs from the authorised view');
      if (!HEX64.test(r.sha256)) throw new StoreContextError('archive hash must be 64 lowercase hex digits');
      const p = r.package as unknown as IndexedPackage;
      if (p.name !== name || typeof p.version !== 'string' || typeof p.integrity !== 'string' || typeof p.file !== 'string') continue;
      out.push({ sha256: r.sha256, p: { name: p.name, version: p.version, integrity: p.integrity, file: p.file, manifest: manifestOf(p), offset: p.offset, length: p.length } });
    }
    return out;
  }

  async packageFile(ctx: AuthorContext, sha256: string, p: { offset: number; length: number }): Promise<Buffer | undefined> {
    if (!HEX64.test(sha256) || !Number.isSafeInteger(p.offset) || !Number.isSafeInteger(p.length) || p.offset < 0 || p.length < 0) return undefined;
    const parts: Buffer[] = [];
    for (let seq = Math.floor(p.offset / CHUNK); seq * CHUNK < p.offset + p.length; seq++) {
      const key = `${sha256}:${seq}`;
      let data = this.cache.get(key);
      if (data === undefined) {
        const c = await this.source.authorChunk(ctx.instanceId, ctx.hostId, sha256, seq);
        if (c === undefined) return undefined;
        if (c.tenantId !== ctx.tenantId) throw new StoreContextError('tenant differs from the authorised view');
        data = c.data;
        if (data.length <= this.cacheMax) {
          while (this.cacheBytes + data.length > this.cacheMax && this.cache.size > 0) {
            const [k, v] = this.cache.entries().next().value as [string, Buffer];
            this.cache.delete(k);
            this.cacheBytes -= v.length;
          }
          this.cache.set(key, data);
          this.cacheBytes += data.length;
        }
      }
      parts.push(data);
    }
    const all = Buffer.concat(parts);
    const start = p.offset - Math.floor(p.offset / CHUNK) * CHUNK;
    return all.subarray(start, start + p.length);
  }
}
