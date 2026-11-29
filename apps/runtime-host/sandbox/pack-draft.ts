// Packing sandbox script (spec 043 AC7, design 4; from the PX prototype `pack.mjs`). Runs INSIDE a one-shot gVisor sandbox
// that mounts only the authoring instance's workspace at /ws (`ro,nosuid,nodev,noexec`) and the author view's `pkg` relay
// (loopback forwarder at 127.0.0.1:18082). No DSH_HOME, HOME, agents home, presets, model or data upstream; no credential.
// Walks the target directory without following links (O_NOFOLLOW opens, fstat checks, the parent re-identified around
// every open), refuses links, hard links, special files, invalid path segments and forbidden files (credentials, data,
// documents, archives; case-insensitive names and magic numbers), packs the root deterministically, resolves its
// dependencies only from the author view (exact, ^, ~; dist.integrity checked; peers satisfied by the closure) and writes
// the canonical archive to stdout. Failure: exit 2 and one JSON line `{ code, items }` on stdout (workspace-relative paths
// or `name@range`, ≤ 200 items of ≤ 512 bytes) — never file contents, exception text or stderr.
// Usage: node pack-draft.ts <workspace-relative dir> <max files> <max bytes>
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { connect, createServer } from 'node:net';

const CORE = process.env.GULING_CORE_DIR ?? '/opt/guling/core';
const ROOT = process.env.GULING_PACK_ROOT ?? '/ws';
const REGISTRY = process.env.GULING_PACK_REGISTRY ?? 'http://127.0.0.1:18082/';
const ARCHIVE_MAX = 64 * 1024 * 1024;
const MANIFEST_MAX = 64 * 1024;
const MAX_DEPTH = 32;
const MAX_ITEMS = 200;
const ITEM_BYTES = 512;
const EXCLUDED_DIRS = new Set(['node_modules', '.git']);

export class PackError extends Error {
  readonly code: string;
  readonly items: string[];
  constructor(code: string, items: readonly string[] = []) {
    super(code);
    this.code = code;
    this.items = [...items];
  }
}

/** PACK_SHAPE (from the dialect through the image, pinned by packages/kernel-dsh/test/runtime-images.test.ts). */
export interface PackShape {
  bundleKey: readonly string[];
}
export function parsePackShape(text: string | undefined): PackShape {
  let v: unknown;
  try {
    v = JSON.parse(text ?? '');
  } catch {
    throw new PackError('pack-failed');
  }
  const k = (v as { bundleKey?: unknown })?.bundleKey;
  if (!Array.isArray(k) || k.length === 0 || k.length > 4 || !k.every((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(x))) throw new PackError('pack-failed');
  return { bundleKey: k as string[] };
}

// eslint-disable-next-line no-control-regex -- the characters refused in a path segment
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
export const badSegment = (s: string) => s === '' || s === '.' || s === '..' || s.includes('/') || BAD_CHARS.test(s) || Buffer.byteLength(s) > 255;

/** Forbidden file names (lower-case comparison): credentials, data, medical images, documents, archives and compression. */
const FORBIDDEN_EXT = new Set([
  'pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'kdbx',
  'csv', 'tsv', 'jsonl', 'ndjson', 'xls', 'xlsx', 'parquet', 'db', 'sqlite', 'sqlite3', 'sav', 'dta', 'sql', 'dump', 'bak', 'mdb', 'accdb', 'avro', 'orc', 'feather', 'h5', 'npy', 'pkl',
  'dcm',
  'pdf', 'doc', 'docx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'rtf',
  'zip', 'gz', 'tgz', 'tar', 'bz2', 'xz', 'zst', '7z', 'rar', 'jar', 'br',
]);
export function forbiddenName(name: string): boolean {
  const n = name.toLowerCase();
  if (n.startsWith('.env') || n === '.npmrc' || n.startsWith('.yarnrc') || n === '.netrc' || n === '.pgpass' || n === '.git-credentials') return true;
  if (n.startsWith('id_rsa') || n.startsWith('id_ed25519') || n.startsWith('id_ecdsa') || n.startsWith('id_dsa')) return true;
  const dot = n.lastIndexOf('.');
  return dot > 0 && FORBIDDEN_EXT.has(n.slice(dot + 1));
}
/** Bytes read from the head of every file for the magic-number check (tar's `ustar` sits at offset 257). */
export const SNIFF_BYTES = 262;
/**
 * Magic numbers of archives, compression, PDF, OLE documents, DICOM (offset 128), SQLite, tar (`ustar` at 257), Parquet
 * and HDF5, whatever the extension.
 */
export function forbiddenContent(head: Buffer): boolean {
  const starts = (...b: number[]) => b.every((x, i) => head[i] === x);
  if (starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06) || starts(0x50, 0x4b, 0x07, 0x08)) return true; // zip
  if (starts(0x1f, 0x8b)) return true; // gzip
  if (starts(0x42, 0x5a, 0x68)) return true; // bzip2
  if (starts(0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)) return true; // xz
  if (starts(0x28, 0xb5, 0x2f, 0xfd)) return true; // zstd
  if (starts(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) return true; // 7z
  if (starts(0x52, 0x61, 0x72, 0x21, 0x1a, 0x07)) return true; // rar
  if (starts(0x25, 0x50, 0x44, 0x46)) return true; // %PDF
  if (starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return true; // OLE
  if (head.subarray(0, 16).toString('latin1') === 'SQLite format 3\u0000') return true; // SQLite
  if (head.length >= 262 && head.subarray(257, 262).toString('latin1') === 'ustar') return true; // tar (POSIX and GNU)
  if (starts(0x50, 0x41, 0x52, 0x31)) return true; // Parquet (PAR1)
  if (starts(0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a)) return true; // HDF5
  return head.length >= 132 && head.subarray(128, 132).toString('latin1') === 'DICM'; // DICOM
}

const always = (f: string) => f === 'package.json' || /^(readme|license|licence)(\.|$)/i.test(f);

/**
 * `files`: directory and file names (an optional trailing `/`), plus the one wildcard form of the DSH plugin templates,
 * `<dir>/*<suffix>` (e.g. `locale/*.json`: the files directly in `<dir>` whose name ends with `<suffix>`). Any other glob
 * character (`?`, `[`, `!`, `{`, a `*` elsewhere or twice) refuses.
 */
const DIR_STAR = /^([^*?[!{]+)\/\*([^*?[!{/]*)$/;
export function filesRule(manifest: Record<string, unknown>): ((path: string) => boolean) | undefined {
  const list = manifest.files;
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length > 1000) throw new PackError('pack-files-unsupported');
  const names: string[] = [];
  const stars: { dir: string; suffix: string }[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') throw new PackError('pack-files-unsupported');
    const refuse = () => new PackError('pack-files-unsupported', [raw.slice(0, ITEM_BYTES)]);
    const star = DIR_STAR.exec(raw.replace(/^\.\//, ''));
    if (star !== null) {
      const dir = star[1]!;
      const suffix = star[2]!;
      if (dir.split('/').some(badSegment) || (suffix !== '' && (badSegment(suffix) || suffix.includes('/')))) throw refuse();
      stars.push({ dir, suffix });
      continue;
    }
    if (/[*?[!{]/.test(raw)) throw refuse();
    const p = raw.replace(/^\.\//, '').replace(/\/$/, '');
    if (p === '' || p.split('/').some(badSegment)) throw refuse();
    names.push(p);
  }
  return (path) =>
    always(path) ||
    names.some((n) => path === n || path.startsWith(`${n}/`)) ||
    stars.some((s) => {
      if (!path.startsWith(`${s.dir}/`)) return false;
      const rest = path.slice(s.dir.length + 1);
      return !rest.includes('/') && rest.length > s.suffix.length && rest.endsWith(s.suffix) && !rest.startsWith('.');
    });
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export function parseManifest(text: string, shape: PackShape): Record<string, unknown> {
  let unsafe = false;
  let v: unknown;
  try {
    v = JSON.parse(text, (k, x) => {
      if (UNSAFE_KEYS.has(k)) unsafe = true;
      return x;
    });
  } catch {
    throw new PackError('pack-manifest-invalid');
  }
  if (unsafe || v === null || typeof v !== 'object' || Array.isArray(v)) throw new PackError('pack-manifest-invalid');
  const m = v as Record<string, unknown>;
  if (typeof m.name !== 'string' || !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(m.name) || m.name.length > 214) throw new PackError('pack-manifest-invalid');
  if (typeof m.version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(m.version)) throw new PackError('pack-manifest-invalid');
  let cur: unknown = m;
  for (const k of shape.bundleKey) cur = cur !== null && typeof cur === 'object' && Object.hasOwn(cur, k) ? (cur as Record<string, unknown>)[k] : undefined;
  if (cur === undefined || cur === null) throw new PackError('pack-not-a-plugin');
  return m;
}

/** Directory handle: an open descriptor, the path it was reached by and its identity (re-checked around every child open). */
interface Dir {
  fd: number;
  path: string;
  rel: string;
  dev: number;
  ino: number;
  depth: number;
}
/** Linux: children are resolved under the open descriptor (`/proc/self/fd/<n>`), never by re-walking the parent path. */
const PROC_FD = existsSync('/proc/self/fd');
const base = (d: Dir) => (PROC_FD ? `/proc/self/fd/${d.fd}` : d.path);
const O_DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const O_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);

/** Test hook (unit tests only): called before each child open, to swap a directory for a link mid-walk. */
export const hooks: { beforeOpen?: (rel: string) => void } = {};

function sameDir(d: Dir): void {
  // The descriptor's directory must still be what the path names (the fallback without /proc re-walks the path).
  const st = fstatSync(d.fd);
  if (!st.isDirectory() || st.dev !== d.dev || st.ino !== d.ino) throw new PackError('pack-path-invalid', [d.rel || '.']);
  if (!PROC_FD) {
    let l: Stats;
    try {
      l = lstatSync(d.path);
    } catch {
      throw new PackError('pack-path-invalid', [d.rel || '.']);
    }
    if (l.isSymbolicLink() || !l.isDirectory() || l.dev !== d.dev || l.ino !== d.ino) throw new PackError('pack-path-invalid', [d.rel || '.']);
  }
}

function openDir(parent: Dir | undefined, name: string, rel: string, missing = 'pack-path-invalid'): Dir {
  if (parent !== undefined) {
    hooks.beforeOpen?.(rel);
    sameDir(parent);
  }
  const path = parent === undefined ? name : join(base(parent), name);
  let fd: number;
  try {
    fd = openSync(path, O_DIR);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new PackError(code === 'ENOENT' ? missing : 'pack-special-file', [rel || '.']);
  }
  const st = fstatSync(fd);
  if (!st.isDirectory()) {
    closeSync(fd);
    throw new PackError('pack-special-file', [rel || '.']);
  }
  const d: Dir = { fd, path: parent === undefined ? name : join(parent.path, name), rel, dev: st.dev, ino: st.ino, depth: parent === undefined ? 0 : parent.depth + 1 };
  if (parent !== undefined) sameDir(parent);
  return d;
}

function readFile(parent: Dir, name: string, rel: string, max: number): Buffer {
  hooks.beforeOpen?.(rel);
  sameDir(parent);
  let fd: number;
  try {
    fd = openSync(join(base(parent), name), O_FILE);
  } catch {
    throw new PackError('pack-special-file', [rel]);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new PackError('pack-special-file', [rel]);
    if (st.size > max) throw new PackError('pack-too-large', [rel]);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    if (off !== st.size) throw new PackError('pack-failed', [rel]);
    sameDir(parent);
    return buf;
  } finally {
    closeSync(fd);
  }
}

export interface WalkResult {
  manifest: Record<string, unknown>;
  files: { path: string; data: Buffer }[];
}

/**
 * Walks `<root>/<dir>`: depth-first, the names of each directory sorted (the deterministic order of `packFiles`), an
 * explicit stack, excluded directories skipped, every forbidden file collected before failing.
 */
export function walkPlugin(root: string, dir: string, shape: PackShape, limits: { files: number; bytes: number }): WalkResult {
  const segs = dir.replace(/\/+$/, '').split('/');
  if (dir === '' || segs.length > MAX_DEPTH || segs.some(badSegment)) throw new PackError('pack-path-invalid', [dir.slice(0, ITEM_BYTES)]);
  const opened: Dir[] = [];
  try {
    let cur = openDir(undefined, root, '');
    opened.push(cur);
    for (const [i, s] of segs.entries()) {
      // A missing level of the draft directory itself is named as such (e.g. a workspace that did not survive a rebuild).
      cur = openDir(cur, s, segs.slice(0, i + 1).join('/'), 'pack-dir-missing');
      opened.push(cur);
    }
    const top = cur;
    const manifest = parseManifest(readFile(top, 'package.json', 'package.json', MANIFEST_MAX).toString('utf8'), shape);
    const include = filesRule(manifest);
    const files: { path: string; data: Buffer }[] = [];
    const forbidden: string[] = [];
    let total = 0;
    // Explicit stack of (directory, its sorted names, next index): no recursion.
    const stack: { d: Dir; names: string[]; i: number }[] = [{ d: top, names: readdirSync(base(top)).toSorted(), i: 0 }];
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      if (frame.i >= frame.names.length) {
        stack.pop();
        if (frame.d !== top) closeSync(frame.d.fd);
        continue;
      }
      const name = frame.names[frame.i++]!;
      const rel = frame.d === top ? name : `${frame.d.rel.slice(top.rel.length + 1)}/${name}`.replace(/^\//, '');
      if (badSegment(name)) throw new PackError('pack-path-invalid', [rel.slice(0, ITEM_BYTES)]);
      const lower = name.toLowerCase();
      let st: Stats;
      try {
        st = lstatSync(join(base(frame.d), name));
      } catch {
        throw new PackError('pack-path-invalid', [rel]);
      }
      if (st.isSymbolicLink()) throw new PackError('pack-special-file', [rel]);
      if (st.isDirectory()) {
        if (EXCLUDED_DIRS.has(lower) || lower.startsWith('.guling-quarantine-')) continue;
        if (frame.d.depth + 1 - top.depth > MAX_DEPTH) throw new PackError('pack-path-invalid', [rel]);
        const child = openDir(frame.d, name, `${frame.d.rel}/${name}`);
        stack.push({ d: child, names: readdirSync(base(child)).toSorted(), i: 0 });
        continue;
      }
      if (!st.isFile() || st.nlink !== 1) throw new PackError('pack-special-file', [rel]);
      if (include !== undefined && !include(rel)) continue;
      if (forbiddenName(name)) {
        forbidden.push(rel);
        continue;
      }
      if (files.length + 1 > limits.files) throw new PackError('pack-too-large', ['files']);
      const data = readFile(frame.d, name, rel, limits.bytes);
      total += data.length;
      if (total > limits.bytes) throw new PackError('pack-too-large', ['bytes']);
      if (forbiddenContent(data.subarray(0, SNIFF_BYTES))) {
        forbidden.push(rel);
        continue;
      }
      files.push({ path: rel, data });
    }
    if (forbidden.length > 0) throw new PackError('pack-forbidden-file', forbidden);
    return { manifest, files };
  } finally {
    for (const d of opened) {
      try {
        closeSync(d.fd);
      } catch {
        // already closed
      }
    }
  }
}

interface ArchiveBuild {
  packFiles(manifest: Record<string, unknown>, files: readonly { path: string; data: Buffer }[]): unknown;
  resolveClosure(root: unknown, o: { registry: string; fetch: typeof fetch; checkPeers: boolean }): Promise<unknown[]>;
  archiveBytes(root: unknown, deps: readonly unknown[]): { bytes: Buffer; sha256: string };
  ArchiveBuildError: new (...a: never[]) => Error & { code?: string; items: readonly string[] };
}

/** Packs `dir`; returns the archive bytes or throws a PackError. */
export async function packDraft(dir: string, limits: { files: number; bytes: number }, shape: PackShape, o: { root?: string; registry?: string; coreDir?: string } = {}): Promise<Buffer> {
  const ab = (await import(join(o.coreDir ?? CORE, 'dsh-plugins/archive-build.ts'))) as ArchiveBuild;
  const walked = walkPlugin(o.root ?? ROOT, dir, shape, limits);
  try {
    const root = ab.packFiles(walked.manifest, walked.files);
    const deps = await ab.resolveClosure(root, { registry: o.registry ?? REGISTRY, fetch: (url) => fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) }), checkPeers: true });
    const { bytes } = ab.archiveBytes(root, deps);
    if (bytes.length > ARCHIVE_MAX) throw new PackError('pack-too-large', ['archive']);
    return bytes;
  } catch (error) {
    if (error instanceof PackError) throw error;
    if (error instanceof ab.ArchiveBuildError) {
      const code = error.code === 'pack-dependency-unavailable' || error.code === 'pack-peer-unsatisfied' || error.code === 'pack-too-large' ? error.code : error.code === 'non-registry-spec' || error.code === 'unsupported-range' ? 'pack-dependency-unavailable' : 'pack-failed';
      throw new PackError(code, error.items);
    }
    throw new PackError('pack-failed');
  }
}

/** One JSON line for a failure: only the code and capped items (names or workspace-relative paths). */
export function failureLine(e: unknown): string {
  const p = e instanceof PackError ? e : new PackError('pack-failed');
  const items = p.items.slice(0, MAX_ITEMS).map((x) => {
    const b = Buffer.from(x, 'utf8');
    return b.length <= ITEM_BYTES ? x : b.subarray(0, ITEM_BYTES).toString('utf8').replace(/�$/, '');
  });
  return `${JSON.stringify({ code: p.code, items })}\n`;
}

/** The packing sandbox reaches the author view only through `/run/up/pkg.sock`; forward the loopback registry port to it. */
const UP_SOCKET = '/run/up/pkg.sock';
function forwardRegistry(): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = createServer((c) => {
      const u = connect(UP_SOCKET);
      c.pipe(u);
      u.pipe(c);
      c.on('error', () => u.destroy());
      u.on('error', () => c.destroy());
    });
    server.once('error', reject);
    server.listen(18082, '127.0.0.1', () => {
      server.unref();
      resolve();
    });
  });
}

const isMain = process.argv[1] !== undefined && process.argv[1].endsWith('pack-draft.ts');
if (isMain) {
  const [dir, files, bytes] = process.argv.slice(2);
  void (async () => {
    try {
      if (process.env.GULING_PACK_REGISTRY === undefined && existsSync(UP_SOCKET)) await forwardRegistry();
      const shape = parsePackShape(process.env.PACK_SHAPE);
      const limits = { files: Math.min(Number(files) || 0, 5000), bytes: Math.min(Number(bytes) || 0, 16 * 1024 * 1024) };
      if (limits.files < 1 || limits.bytes < 1) throw new PackError('pack-failed');
      const archive = await packDraft(dir ?? '', limits, shape);
      process.stdout.write(archive, () => process.exit(0));
    } catch (error) {
      process.stdout.write(failureLine(error), () => process.exit(2));
    }
  })();
}
