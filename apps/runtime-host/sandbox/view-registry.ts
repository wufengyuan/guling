// The loopback view registry of an intake `reference` sandbox (spec 041 design 4.2): 127.0.0.1:18082 serves exactly the
// candidate archive of this job (`GULING_INTAKE_DIR`/archive) with the package source's metadata rules (registry-view.ts,
// copied into the sandbox root). Its answers are never a decision basis: reference rows are consistency data only.
// Spec 050: every package file it hands out is reported on stdout (`served {"name","version"}`) to the prep runner.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const CORE = process.env.GULING_CORE_DIR ?? '/opt/guling/core';
const DIR = process.env.GULING_INTAKE_DIR ?? '/in';
const PORT = Number(process.env.GULING_VIEW_PORT ?? 18082);
interface ViewPackage {
  name: string;
  version: string;
  integrity: string;
  file: string;
  manifest: Record<string, unknown>;
}
// The copied core modules, typed structurally (the sandbox never imports host code).
const archive = (await import(join(CORE, 'dsh-plugins/archive.ts'))) as {
  readArchive(bytes: Buffer): { doc: { packages: { name: string; version: string; integrity: string; file: string }[] }; files: Map<string, Buffer> };
  packageJsonOf(tgz: Buffer): Record<string, unknown>;
  integrityOf(b: Uint8Array): string;
};
const view = (await import(join(CORE, 'dsh-plugins/registry-view.ts'))) as {
  viewTarball(c: readonly ViewPackage[]): ViewPackage;
  viewPackument(name: string, c: readonly ViewPackage[]): Record<string, unknown>;
  ViewRefusal: new (status: number, code: string) => Error & { status: number; code: string };
};

const read = archive.readArchive(readFileSync(join(DIR, 'archive')));
const packages = read.doc.packages.map((p) => ({ ...p, manifest: archive.packageJsonOf(read.files.get(`packages/${p.file}`)!) }));

const server = createServer((req, res) => {
  req.resume();
  const send = (status: number, body: Buffer | string, type = 'application/json') => res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }).end(body);
  try {
    if (req.method !== 'GET') return send(405, '{}');
    const url = req.url ?? '/';
    const t = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+\.tgz)$/.exec(url);
    if (t) {
      const p = view.viewTarball(packages.filter((x) => x.name === decodeURIComponent(t[1]!) && x.file === t[2]));
      const bytes = read.files.get(`packages/${p.file}`)!;
      if (archive.integrityOf(bytes) !== p.integrity) return send(500, '{"code":"integrity-mismatch-refused"}');
      // Spec 050: one line per package file handed out, for the launcher's served list (never a decision on its own).
      process.stdout.write(`served ${JSON.stringify({ name: p.name, version: p.version })}\n`);
      return send(200, bytes, 'application/octet-stream');
    }
    const name = decodeURIComponent(url.slice(1));
    return send(200, JSON.stringify(view.viewPackument(name, packages.filter((x) => x.name === name))));
  } catch (error) {
    const status = error instanceof view.ViewRefusal ? error.status : 500;
    return send(status, JSON.stringify({ code: error instanceof view.ViewRefusal ? error.code : 'internal' }));
  }
});
server.listen(PORT, '127.0.0.1', () => process.stdout.write('view-registry ready\n'));
