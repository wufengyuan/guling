// PX-E11 prototypes (NOT product), driver side: canonical plugin archives (ADR-0047 "插件归档") and the read-only
// package source `package-source` whose view is scoped by archive hashes (ADR-0047 "内部包源"). The archive DB is an
// in-memory table here (the product keeps it in the platform database with RLS).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { STAMP_HEADER, StampVerifier, type HostRegistration } from '../px-gates/host/stamp.ts';

// ---- deterministic ustar writer (sorted entries, mtime 0, uid/gid 0, mode 0644) ----
export function tar(entries: { path: string; data: Buffer; type?: string; linkname?: string }[], opts: { sort?: boolean } = {}): Buffer {
  const list = opts.sort === false ? entries : entries.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out: Buffer[] = [];
  for (const e of list) {
    const h = Buffer.alloc(512);
    const name = Buffer.from(e.path, 'latin1');
    if (name.length > 100) throw new Error(`path too long for ustar: ${e.path}`);
    name.copy(h, 0);
    h.write('0000644\0', 100, 'latin1'); h.write('0000000\0', 108, 'latin1'); h.write('0000000\0', 116, 'latin1');
    h.write(e.data.length.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write(e.type ?? '0', 156, 'latin1');
    if (e.linkname) h.write(e.linkname, 157, 'latin1');
    h.write('ustar\0', 257, 'latin1'); h.write('00', 263, 'latin1');
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
    out.push(h, e.data, Buffer.alloc((512 - (e.data.length % 512)) % 512));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}

export const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
export const sha512i = (b: Buffer) => 'sha512-' + createHash('sha512').update(b).digest('base64');
export function readPkgJson(tgz: string): any { return JSON.parse(execFileSync('tar', ['-xzOf', tgz, 'package/package.json'], { encoding: 'utf8' })); }

export interface PackageFile { name: string; version: string; integrity: string; file: string; bytes: Buffer; manifest: any }
export function loadTarball(path: string): PackageFile {
  const { readFileSync } = require_fs();
  const bytes = readFileSync(path) as Buffer;
  const manifest = readPkgJson(path);
  return { name: manifest.name, version: manifest.version, integrity: sha512i(bytes), file: path.split('/').pop()!, bytes, manifest };
}
function require_fs() { return process.getBuiltinModule('node:fs') as typeof import('node:fs'); }

export interface ArchiveDoc { format: 1; root: string; packages: { name: string; version: string; integrity: string; file: string }[]; lockfile: string; manifest: any }
/** Canonical archive: archive.json (keys in fixed order) + packages/<file>, sorted, as a plain ustar. */
export function buildArchive(root: PackageFile, deps: PackageFile[], lockfile: string): { bytes: Buffer; hash: string; doc: ArchiveDoc } {
  const all = [root, ...deps.toSorted((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))];
  const doc: ArchiveDoc = { format: 1, root: `${root.name}@${root.version}`, packages: all.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file })), lockfile, manifest: root.manifest };
  const bytes = tar([{ path: 'archive.json', data: Buffer.from(JSON.stringify(doc)) }, ...all.map((p) => ({ path: `packages/${p.file}`, data: p.bytes }))]);
  return { bytes, hash: sha256(bytes), doc };
}

// ---- package-source ----
export type ArchiveStatus = 'candidate' | 'pending' | 'published';
export interface ArchiveRow { hash: string; owner: string /* tenant id or 'platform' */; status: ArchiveStatus; author?: string; reviewer?: string; packages: PackageFile[]; root: string }
export interface InstanceReg { tenant: string; kind: 'prep' | 'authoring'; member?: string; view?: string[] }
export interface PkgSource {
  url: string;
  archives: Map<string, ArchiveRow>;
  opened: Map<string, Set<string>>; // tenant -> platform archive hashes opened
  instances: Map<string, InstanceReg>; // registered by the runtime host (authenticated control channel)
  log: { t: number; inst?: string; path: string; status: number; reason?: string }[];
  tamper?: { key: string; bytes: Buffer; skipOwnCheck: boolean };
  close(): Promise<void>;
}

export async function startPkgSource(hosts: Map<string, HostRegistration>, port = 0): Promise<PkgSource> {
  const verifier = new StampVerifier(hosts);
  const ps: PkgSource = { url: '', archives: new Map(), opened: new Map(), instances: new Map(), log: [], close: async () => {} };
  const visible = (tenant: string, a: ArchiveRow) => a.owner === tenant || (a.owner === 'platform' && (ps.opened.get(tenant)?.has(a.hash) ?? false));
  /** The view: never taken from the request. Preparation: the host-registered hashes, each re-checked for tenant
   *  visibility and status; authoring: computed here from the DB (published + pending where member is author/reviewer). */
  const viewOf = (inst: string, tenant: string): ArchiveRow[] => {
    const reg = ps.instances.get(inst);
    if (!reg || reg.tenant !== tenant) return [];
    if (reg.kind === 'authoring') return [...ps.archives.values()].filter((a) => visible(tenant, a) && (a.status === 'published' || (a.status === 'pending' && (a.author === reg.member || a.reviewer === reg.member))));
    return (reg.view ?? []).map((h) => ps.archives.get(h)).filter((a): a is ArchiveRow => !!a && visible(tenant, a) && (a.status === 'published' || a.status === 'candidate'));
  };
  const server: Server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const stamp = req.headers[STAMP_HEADER];
    let inst = '';
    const done = (status: number, body: Buffer | string, reason?: string, type = 'application/json') => { ps.log.push({ t: Date.now(), inst, path, status, reason }); res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) }).end(body); };
    if (typeof stamp !== 'string') return done(403, '{}', 'missing-stamp');
    try { inst = JSON.parse(Buffer.from(stamp.split('.')[0]!, 'base64url').toString()).inst; } catch { return done(403, '{}', 'malformed-stamp'); }
    const payloadHost = (() => { try { return JSON.parse(Buffer.from(stamp.split('.')[0]!, 'base64url').toString()).host as string; } catch { return ''; } })();
    const tenant = hosts.get(payloadHost)?.tenant ?? '';
    const v = verifier.verify(stamp, { inst, tenant }, req.method ?? '', req.url ?? '/', Buffer.alloc(0));
    if (!v.ok) return done(403, '{}', v.reason);
    const view = viewOf(inst, tenant);
    // Registry-default tarball path (`/<name>/-/<base>-<version>.tgz`): pnpm then leaves the URL out of the lockfile,
    // so an archive's lockfile does not depend on which view or archive served it (determinism finding, PX-E11).
    const tb = /^\/((?:@[^/]+\/)?[^/@]+)\/-\/[^/]+-(\d[^/]*)\.tgz$/.exec(path);
    if (tb) {
      const p = view.flatMap((a) => a.packages).find((x) => x.name === tb[1] && x.version === tb[2]);
      if (!p) return done(404, '{}', 'not-in-view');
      const key = `${p.name}@${p.version}`;
      const bytes = ps.tamper?.key === key ? ps.tamper.bytes : p.bytes;
      if (!(ps.tamper?.key === key && ps.tamper.skipOwnCheck) && sha512i(bytes) !== p.integrity) return done(500, '{}', 'integrity-mismatch-refused');
      return done(200, bytes, undefined, 'application/octet-stream');
    }
    const name = path.slice(1);
    const versions: Record<string, any> = {};
    const integ = new Map<string, string>();
    for (const a of view) for (const p of a.packages) {
      if (p.name !== name) continue;
      if (integ.has(p.version) && integ.get(p.version) !== p.integrity) return done(409, '{}', 'name-version-conflict-in-view');
      integ.set(p.version, p.integrity);
      const { scripts, ...rest } = p.manifest;
      versions[p.version] = { ...rest, ...(scripts ? { scripts } : {}), ...(scripts?.install || scripts?.preinstall || scripts?.postinstall ? { hasInstallScript: true } : {}), dist: { tarball: `http://127.0.0.1:18082/${p.name}/-/${p.name.split('/').pop()}-${p.version}.tgz`, integrity: p.integrity } };
    }
    if (!Object.keys(versions).length) return done(404, JSON.stringify({ error: 'not found' }), 'not-in-view');
    const latest = Object.keys(versions).toSorted((x, y) => x.localeCompare(y, undefined, { numeric: true })).at(-1)!;
    done(200, JSON.stringify({ name, 'dist-tags': { latest }, versions, time: Object.fromEntries(Object.keys(versions).map((k) => [k, '2026-11-01T00:00:00.000Z'])) }));
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  ps.url = `http://host.docker.internal:${(server.address() as AddressInfo).port}`;
  ps.close = async () => { server.closeAllConnections(); await new Promise((r) => server.close(() => r(null))); };
  return ps;
}

/** ADR-0047 "同一租户可见范围内同一 name@version 只能有一个完整性值". */
export function collisions(ps: PkgSource, tenant: string, candidate: PackageFile[]): string[] {
  const seen = new Map<string, string>();
  for (const a of ps.archives.values()) {
    const vis = a.owner === tenant || (a.owner === 'platform' && (ps.opened.get(tenant)?.has(a.hash) ?? false));
    if (!vis || a.status === 'candidate') continue;
    for (const p of a.packages) seen.set(`${p.name}@${p.version}`, p.integrity);
  }
  return candidate.filter((p) => seen.has(`${p.name}@${p.version}`) && seen.get(`${p.name}@${p.version}`) !== p.integrity).map((p) => `${p.name}@${p.version}`);
}

/** Read back an archive this module wrote (driver side only; intake proper parses archives inside a sandbox). */
export function readArchive(bytes: Buffer): { doc: ArchiveDoc; packages: PackageFile[]; hash: string } {
  const files = new Map<string, Buffer>();
  let off = 0;
  while (off + 512 <= bytes.length) {
    const h = bytes.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString('latin1').replace(/\0.*$/s, '');
    const size = parseInt(h.subarray(124, 136).toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
    files.set(name, bytes.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const doc = JSON.parse(files.get('archive.json')!.toString('utf8')) as ArchiveDoc;
  const packages = doc.packages.map((p) => {
    const b = files.get(`packages/${p.file}`)!;
    const tmp = `/tmp/pxb-${process.pid}-${p.file}`;
    const fs = require_fs(); fs.writeFileSync(tmp, b);
    try { return { ...p, bytes: Buffer.from(b), manifest: readPkgJson(tmp) }; } finally { fs.rmSync(tmp, { force: true }); }
  });
  return { doc, packages, hash: sha256(bytes) };
}
