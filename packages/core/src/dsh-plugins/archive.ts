// ADR-0047 archives (spec 040): deterministic ustar writer / reader (from the PX-E11 prototype
// `experiments/px-gates-b/market.ts`): sorted entries, mtime 0, uid / gid 0, mode 0644, regular files only. Package files
// are this tar gzipped with a fixed header. Used by the fixture build (9.2), the package source and 9.3 intake.
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

export interface TarEntry {
  path: string;
  data: Buffer;
}

export function tar(entries: readonly TarEntry[]): Buffer {
  const list = entries.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out: Buffer[] = [];
  for (const e of list) {
    const h = Buffer.alloc(512);
    const name = Buffer.from(e.path, 'utf8');
    if (name.length > 100) throw new Error(`path too long for ustar: ${e.path}`);
    name.copy(h, 0);
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(`${e.data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write('0', 156, 'latin1');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    out.push(h, e.data, Buffer.alloc((512 - (e.data.length % 512)) % 512));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}

/** Regular-file entries of a ustar buffer (refuses anything else). */
export function untar(bytes: Buffer): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  while (off + 512 <= bytes.length) {
    const h = bytes.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const type = String.fromCharCode(h[156]!);
    const size = parseInt(h.subarray(124, 136).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
    if (type !== '0' && type !== '\0') throw new Error(`unsupported tar entry type ${type} for ${name}`);
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`unsafe tar path ${name}`);
    out.push({ path: name, data: Buffer.from(bytes.subarray(off + 512, off + 512 + size)) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** gzip with a fixed header (mtime 0, OS byte 3) so macOS and Linux builds produce the same bytes. */
export function gzipFixed(data: Buffer): Buffer {
  const z = gzipSync(data, { level: 9 });
  z[4] = 0;
  z[5] = 0;
  z[6] = 0;
  z[7] = 0;
  z[9] = 3;
  return z;
}

export const sha256Hex = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
export const integrityOf = (b: Uint8Array) => `sha512-${createHash('sha512').update(b).digest('base64')}`;

export interface ArchiveDoc {
  format: 1;
  root: string;
  packages: { name: string; version: string; integrity: string; file: string }[];
  bundled: string[];
  lockfile: string;
}

/** Reads an archive (`archive.json` + `packages/<file>`); throws on anything malformed. */
export function readArchive(bytes: Buffer): { doc: ArchiveDoc; files: Map<string, Buffer> } {
  const files = new Map(untar(bytes).map((e) => [e.path, e.data] as const));
  const raw = files.get('archive.json');
  if (raw === undefined) throw new Error('archive.json missing');
  const doc = JSON.parse(raw.toString('utf8')) as ArchiveDoc;
  if (doc.format !== 1 || !Array.isArray(doc.packages) || typeof doc.root !== 'string') throw new Error('archive.json invalid');
  for (const p of doc.packages) if (!files.has(`packages/${p.file}`)) throw new Error(`archive package file missing: ${p.file}`);
  return { doc, files };
}

/** `package/package.json` of a package file (gzipped ustar with exactly one top-level `package/` prefix). */
export function packageJsonOf(tgz: Buffer): Record<string, unknown> {
  const entries = untar(gunzipSync(tgz, { maxOutputLength: 256 * 1024 * 1024 }));
  if (entries.some((e) => !e.path.startsWith('package/'))) throw new Error('package file entries must all be under package/');
  const pj = entries.find((e) => e.path === 'package/package.json');
  if (pj === undefined) throw new Error('package.json missing');
  return JSON.parse(pj.data.toString('utf8')) as Record<string, unknown>;
}
