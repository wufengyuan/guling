// Spec 041 design 7 (AC8, R123): `pnpm market:vulndb import <tar>` — an operator-supplied offline Trivy database. Only
// a tar (optionally gzip) holding exactly the regular files `trivy.db` and `metadata.json` is accepted: no links,
// directories, other files or path tricks. Streamed (the database is over a gigabyte): written to `<dest>/db/` through
// temporary names, renamed only after the whole archive checked out. Returns the digest and the database's UpdatedAt
// for the platform admin's import record (`POST /api/platform/market/vulndb-imports`).
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';

export class VulndbRejected extends Error {}

const EXPECTED = new Set(['trivy.db', 'metadata.json']);
const fail = (why: string): never => {
  throw new VulndbRejected(why);
};

/** Streams `tarPath` into `<dest>/db/{trivy.db,metadata.json}`; throws VulndbRejected (nothing replaced) on anything unexpected. */
export async function importVulndb(tarPath: string, dest: string): Promise<{ digest: string; updatedAt: Date; bytes: number }> {
  const db = join(dest, 'db');
  mkdirSync(db, { recursive: true });
  const head = readFileSync(tarPath, { flag: 'r' }).subarray(0, 2);
  const gz = head[0] === 0x1f && head[1] === 0x8b;
  const src = createReadStream(tarPath);
  const stream = gz ? src.pipe(createGunzip()) : src;
  const seen = new Set<string>();
  const hash = createHash('sha256');
  let size = 0;
  let pending: Buffer = Buffer.alloc(0);
  let remaining = 0;
  let padding = 0;
  let current: { name: string; out: WriteStream } | undefined;
  let ended = false;
  const tmp = (n: string) => join(db, `.${n}.importing`);
  try {
    for await (const chunk of stream) {
      pending = pending.length === 0 ? (chunk as Buffer) : Buffer.concat([pending, chunk as Buffer]);
      while (!ended) {
        if (current !== undefined) {
          if (pending.length === 0) break;
          const n = Math.min(remaining, pending.length);
          const part = pending.subarray(0, n);
          if (current.name === 'trivy.db') hash.update(part);
          if (!current.out.write(part)) await new Promise<void>((r) => current!.out.once('drain', () => r()));
          pending = pending.subarray(n);
          remaining -= n;
          if (remaining > 0) break;
          await new Promise<void>((r, j) => current!.out.end((e?: Error | null) => (e ? j(e) : r())));
          current = undefined;
          continue;
        }
        if (padding > 0) {
          const n = Math.min(padding, pending.length);
          pending = pending.subarray(n);
          padding -= n;
          if (padding > 0) break;
        }
        if (pending.length < 512) break;
        const h = pending.subarray(0, 512);
        pending = pending.subarray(512);
        if (h.every((b) => b === 0)) {
          ended = true;
          break;
        }
        const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '').replace(/^\.\//, '');
        const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
        const type = String.fromCharCode(h[156]!);
        const len = parseInt(h.subarray(124, 136).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
        if (prefix !== '' || (type !== '0' && type !== '\0') || !EXPECTED.has(name) || seen.has(name) || !Number.isSafeInteger(len)) fail(`unexpected tar entry (only regular trivy.db and metadata.json are accepted)`);
        if (name === 'metadata.json' && len > 64 * 1024) fail('metadata.json too large');
        seen.add(name);
        size += len;
        remaining = len;
        padding = (512 - (len % 512)) % 512;
        current = { name, out: createWriteStream(tmp(name), { mode: 0o644 }) };
        if (len === 0) {
          await new Promise<void>((r) => current!.out.end(r));
          current = undefined;
        }
      }
    }
    if (current !== undefined || remaining > 0) fail('truncated tar');
    if (seen.size !== EXPECTED.size) fail('trivy.db and metadata.json are both required');
    const meta = JSON.parse(readFileSync(tmp('metadata.json'), 'utf8')) as { UpdatedAt?: unknown };
    const updatedAt = new Date(typeof meta.UpdatedAt === 'string' ? meta.UpdatedAt : NaN);
    if (Number.isNaN(updatedAt.getTime())) fail('metadata.json has no UpdatedAt');
    for (const n of EXPECTED) renameSync(tmp(n), join(db, n));
    return { digest: hash.digest('hex'), updatedAt, bytes: size };
  } catch (error) {
    current?.out.destroy();
    for (const n of EXPECTED) rmSync(tmp(n), { force: true });
    if (error instanceof VulndbRejected) throw error;
    throw new VulndbRejected(`unreadable tar: ${(error as Error).message}`);
  }
}
