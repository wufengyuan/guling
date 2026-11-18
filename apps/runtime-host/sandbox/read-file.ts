// Process 1 of an intake `read-file` sandbox (spec 041 design 4.2): no network; reads one file of one package of the
// job's archive (`GULING_READ` = { name, version, path }) and writes it base64 to stdout (≤ 1 MiB). The server has already
// matched the path verbatim against the stored file list; this script only refuses anything it cannot find exactly.
// Failure: exit 2 and a reason code only. Core archive helpers are a read-only copy in the sandbox root.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const CORE = process.env.GULING_CORE_DIR ?? '/opt/guling/core';
const DIR = process.env.GULING_INTAKE_DIR ?? '/in';
try {
  const want = JSON.parse(process.env.GULING_READ ?? 'null') as { name: string; version: string; path: string } | null;
  if (want === null || typeof want.name !== 'string' || typeof want.version !== 'string' || typeof want.path !== 'string') throw new Error('request');
  const archive = (await import(join(CORE, 'dsh-plugins/archive.ts'))) as {
    readArchive(bytes: Buffer): { doc: { packages: { name: string; version: string; file: string }[] }; files: Map<string, Buffer> };
    untar(bytes: Buffer): { path: string; data: Buffer }[];
  };
  const read = archive.readArchive(readFileSync(join(DIR, 'archive')));
  const p = read.doc.packages.find((x) => x.name === want.name && x.version === want.version);
  if (p === undefined) throw new Error('package');
  const entries = archive.untar(gunzipSync(read.files.get(`packages/${p.file}`)!, { maxOutputLength: 64 * 1024 * 1024 }));
  const hit = entries.filter((e) => e.path === `package/${want.path}`);
  if (hit.length !== 1 || hit[0]!.data.length > 1024 * 1024) throw new Error('file');
  process.stdout.write(`${hit[0]!.data.toString('base64')}\n`);
} catch {
  process.stdout.write('file-not-found\n');
  process.exitCode = 2;
}
