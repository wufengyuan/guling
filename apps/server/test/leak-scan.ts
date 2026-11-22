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
