// Spec 023 AC18 (review revision, T016): the host-side read-only workspace scan of the leak test. Walks with `readdir` +
// `lstat` only, never follows a symbolic link (its target string from `readlink` is scanned as text, the target is never
// opened), never leaves the root, opens regular files with O_NOFOLLOW, and skips (and counts) devices, FIFOs and sockets.
// Never used on DSH_HOME (CLAUDE.md "不碰 DSH 内部"): the caller passes the workspace root only.
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

export interface ScanResult {
  /** Relative paths (or `link:<path>` for a link's target string) containing a needle. */
  hits: string[];
  files: number;
  links: number;
  /** Devices, FIFOs, sockets and anything else that is not a file, directory or link. */
  skipped: number;
}

const MAX_FILE = 64 * 1024 * 1024;

export async function scanWorkspace(root: string, needles: readonly string[]): Promise<ScanResult> {
  const base = resolve(root);
  const out: ScanResult = { hits: [], files: 0, links: 0, skipped: 0 };
  const contains = (buf: Buffer) => needles.some((n) => buf.includes(Buffer.from(n, 'utf8')));
  const walk = async (dir: string): Promise<void> => {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const rel = relative(base, path);
      if (rel.startsWith('..') || rel.split(sep).includes('..')) continue; // never outside the root
      const st = await lstat(path);
      if (st.isSymbolicLink()) {
        out.links++;
        if (contains(Buffer.from(await readlink(path), 'utf8'))) out.hits.push(`link:${rel}`);
      } else if (st.isDirectory()) {
        await walk(path);
      } else if (st.isFile()) {
        out.files++;
        const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const size = Math.min(st.size, MAX_FILE);
          const buf = Buffer.alloc(size);
          await fh.read(buf, 0, size, 0);
          if (contains(buf)) out.hits.push(rel);
        } finally {
          await fh.close();
        }
      } else {
        out.skipped++;
      }
    }
  };
  if (!(await lstat(base)).isDirectory()) throw new Error('workspace root is not a directory');
  await walk(base);
  return out;
}

export interface TarScanResult {
  /** Entry names (or `link:<name>` for a link's target string) containing a needle. */
  hits: string[];
  files: number;
  links: number;
  /** Devices, FIFOs and other special entries (counted, never read). */
  special: number;
}

const field = (b: Buffer, at: number, len: number) => {
  const raw = b.subarray(at, at + len);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? len : end).toString('utf8');
};

/**
 * Spec 023 AC18 (security review L6): scans a tar stream (ustar / GNU / pax) in memory — the host-side copy of a
 * workspace never touches the disk. Regular bodies and the target strings of symbolic and hard links are scanned as
 * bytes; links are never resolved; devices, FIFOs and other special entries are counted. Pax and GNU long-name records
 * are scanned as text too (names may carry a value).
 */
export function scanTarStream(tar: Buffer, needles: readonly string[]): TarScanResult {
  const out: TarScanResult = { hits: [], files: 0, links: 0, special: 0 };
  const contains = (buf: Buffer) => needles.some((n) => buf.includes(Buffer.from(n, 'utf8')));
  let off = 0;
  let longName: string | undefined;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = Number.parseInt(field(h, 124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('malformed tar header');
    const type = String.fromCharCode(h[156]!);
    const prefix = field(h, 345, 155);
    const name = longName ?? (prefix === '' ? field(h, 0, 100) : `${prefix}/${field(h, 0, 100)}`);
    longName = undefined;
    const body = tar.subarray(off + 512, off + 512 + size);
    if (type === '0' || type === '\0' || type === '7') {
      out.files++;
      if (contains(body) || contains(Buffer.from(name))) out.hits.push(name);
    } else if (type === '1' || type === '2') {
      out.links++;
      if (contains(Buffer.from(field(h, 157, 100)))) out.hits.push(`link:${name}`);
    } else if (type === '5') {
      if (contains(Buffer.from(name))) out.hits.push(name);
    } else if (type === 'L' || type === 'x' || type === 'g') {
      if (contains(body)) out.hits.push(`meta:${name}`);
      if (type === 'L') longName = body.toString('utf8').replace(/\0+$/, '');
    } else {
      out.special++;
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
