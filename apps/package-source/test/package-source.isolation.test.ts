// Spec 040 AC4: the package source's view authorisation, stamps, view-only serving, integrity, name@version conflicts and
// non-registry dependency specs; AC20 / REQ-KER-011: the fixture store refuses to start on any mismatch. Synthetic
// packages only; the database view authorisation, host registry and nonce store are in-memory stand-ins here (the
// database function itself is covered by packages/db/test/personal-capabilities.isolation.test.ts).
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gzipFixed, integrityOf, sha256Hex, tar } from '@guling/core';
import { devPki, newStampKey, signStamp, type HostRegistration, type NonceStore } from '@guling/relay-stamp';
import { listenPackageSource, type Listening, type PkgView } from '../src/server.ts';
import { FixtureArchiveStore, FixtureStoreError, type ArchiveStore, type StoredPackage, type ViewContext } from '../src/store.ts';

const TMP = resolve(import.meta.dirname, '../../../.tmp');
const T1 = randomUUID();
const T2 = randomUUID();
const H1 = 'runtime-dsh-p1';
const H2 = 'runtime-dsh-p2';
const k1 = newStampKey();
const k2 = newStampKey();
const INST = 'pi-pkgsrc-1';

function packageFile(name: string, version: string, manifest: Record<string, unknown> = {}): { pkg: StoredPackage; bytes: Buffer } {
  const m = { name, version, ...manifest };
  const bytes = gzipFixed(tar([{ path: 'package/package.json', data: Buffer.from(JSON.stringify(m)) }, { path: 'package/README.md', data: Buffer.from('synthetic') }]));
  return { pkg: { name, version, integrity: integrityOf(bytes), file: `${name.split('/').pop()}-${version}.tgz`, manifest: m }, bytes };
}
/** In-memory store: archive hash → packages (+ optional tampered bytes). */
class MemoryStore implements ArchiveStore {
  readonly archives = new Map<string, { pkgs: StoredPackage[]; bytes: Map<string, Buffer> }>();
  add(sha: string, items: { pkg: StoredPackage; bytes: Buffer }[]): void {
    this.archives.set(sha, { pkgs: items.map((i) => i.pkg), bytes: new Map(items.map((i) => [`${i.pkg.name}@${i.pkg.version}`, i.bytes])) });
  }
  async get(_c: ViewContext, sha: string) {
    return this.archives.get(sha)?.pkgs;
  }
  async visibleTo(_c: ViewContext, sha: string) {
    return this.archives.has(sha);
  }
  async packageFile(_c: ViewContext, sha: string, name: string, version: string) {
    return this.archives.get(sha)?.bytes.get(`${name}@${version}`);
  }
}

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);
const E = 'e'.repeat(64);
const store = new MemoryStore();
const host = packageFile('@guling-fixture/host-tool', '1.0.0');
const util = packageFile('@guling-fixture/util', '1.0.0');
const utilOther = packageFile('@guling-fixture/util', '1.0.0', { description: 'different bytes, same name@version' });
const bad = packageFile('@guling-fixture/badspec', '1.0.0', { dependencies: { x: 'file:../x' } });
const tampered = packageFile('@guling-fixture/tampered', '1.0.0');
store.add(A, [host, util]);
store.add(B, [utilOther]);
store.add(C, [bad]);
store.add(D, [{ pkg: tampered.pkg, bytes: Buffer.concat([tampered.bytes, Buffer.from('x')]) }]);
store.add(E, [packageFile('@guling-fixture/other', '1.0.0')]);

let views: Map<string, PkgView>;
let dir: string;
let pki: ReturnType<typeof devPki>;
let server: Listening;
const regs = new Map<string, HostRegistration>([
  [H1, { tenantId: T1, hostClass: 'personal', publicKeyPem: k1.publicKeyPem, keyId: k1.keyId }],
  [H2, { tenantId: T2, hostClass: 'personal', publicKeyPem: k2.publicKeyPem, keyId: k2.keyId }],
]);
const seen = new Set<string>();
const nonces: NonceStore = { claim: async (h, n) => (seen.has(`${h}:${n}`) ? false : (seen.add(`${h}:${n}`), true)) };
const logs: Record<string, unknown>[] = [];
let clients: Record<string, { cert: string; key: string }>;

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  dir = mkdtempSync(join(TMP, 'pkgsrc-'));
  pki = devPki(dir, 'pkgsrc-test-ca', 2);
  clients = { [H1]: pki.issue('h1', H1, 'clientAuth'), [H2]: pki.issue('h2', H2, 'clientAuth') };
  views = new Map([[`${INST}|${H1}|3`, { tenantId: T1, view: [A, B, C, D], startedAt: new Date() }]]);
  server = await listenPackageSource({
    host: '127.0.0.1', port: 0, tls: { ca: pki.ca, ...pki.issue('srv', 'package-source.kernel-p1', 'serverAuth') }, hosts: new Set([H1, H2]),
    registry: { lookup: async (h) => regs.get(h) }, nonces, store, prepareTimeoutMs: 120_000, log: (e) => logs.push(e),
    auth: { view: async (i, h, g) => views.get(`${i}|${h}|${g}`) },
  });
});
afterAll(async () => {
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

function get(path: string, o: { stamp?: string | null; client?: string; vw?: string[]; gen?: number; key?: typeof k1; host?: string; tenant?: string; inst?: string } = {}): Promise<{ status: number; body: string; code?: string }> {
  const h = o.host ?? H1;
  const stamp = o.stamp === null ? undefined : (o.stamp ?? signStamp(o.key ?? k1, { host: h, tenant: o.tenant ?? T1, inst: o.inst ?? INST, m: 'GET', p: path, body: Buffer.alloc(0), view: { vk: 'prep', vw: o.vw ?? [A], gen: o.gen ?? 3 } }));
  const c = clients[o.client ?? H1]!;
  return new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port: server.port, path, method: 'GET', ca: pki.ca, cert: c.cert, key: c.key, servername: 'package-source.kernel-p1', headers: stamp ? { 'x-guling-stamp': stamp } : {} }, (resp) => {
      const chunks: Buffer[] = [];
      resp.on('data', (d: Buffer) => chunks.push(d));
      resp.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let code: string | undefined;
        try {
          code = JSON.parse(body).code;
        } catch {
          code = undefined;
        }
        res({ status: resp.statusCode ?? 0, body, code });
      });
    });
    r.on('error', rej);
    r.end();
  });
}
const META = '/@guling-fixture%2Fhost-tool';
const FILE = '/@guling-fixture/host-tool/-/host-tool-1.0.0.tgz';

describe('REQ-EGR-005 包源（规格 040 AC4）', () => {
  it('REQ-EGR-005 包源视图须为 server 授权视图的子集', async () => {
    expect((await get(META, { vw: [A] })).status).toBe(200);
    expect(await get(META, { vw: [A, E] })).toMatchObject({ status: 403, code: 'view-not-authorized' }); // E outside the authorised view
    // not preparing / no record for this generation
    expect(await get(META, { gen: 4 })).toMatchObject({ status: 403, code: 'view-not-authorized' });
    // another host: the record belongs to H1
    expect(await get(META, { host: H2, key: k2, tenant: T2, client: H2 })).toMatchObject({ status: 403, code: 'view-not-authorized' });
    // timed out
    views.set(`${INST}|${H1}|5`, { tenantId: T1, view: [A], startedAt: new Date(Date.now() - 121_000) });
    expect(await get(META, { gen: 5 })).toMatchObject({ status: 403, code: 'view-not-authorized' });
  });

  it('REQ-EGR-005 包源视图外的包不可取', async () => {
    const meta = JSON.parse((await get(META)).body);
    expect(Object.keys(meta.versions)).toEqual(['1.0.0']);
    expect(meta.versions['1.0.0'].dist).toEqual({ tarball: `http://127.0.0.1:18082/@guling-fixture/host-tool/-/host-tool-1.0.0.tgz`, integrity: host.pkg.integrity });
    const file = await get(FILE);
    expect(file.status).toBe(200);
    expect(await get('/@guling-fixture%2Fother', { vw: [A] })).toMatchObject({ status: 404, code: 'not-in-view' });
    expect(await get('/@guling-fixture/other/-/other-1.0.0.tgz', { vw: [A] })).toMatchObject({ status: 404, code: 'not-in-view' });
    // a stamp signed by another tenant's host for this instance (registration tenant ≠ the record's tenant)
    views.set(`${INST}|${H2}|3`, { tenantId: T1, view: [A], startedAt: new Date() });
    expect(await get(META, { host: H2, key: k2, tenant: T2, client: H2 })).toMatchObject({ status: 403, code: 'stamp-invalid' });
    // the stamp's host differs from the TLS client
    expect(await get(META, { client: H2 })).toMatchObject({ status: 403, code: 'stamp-host-mismatch' });
    // forged view: widened after signing
    const good = signStamp(k1, { host: H1, tenant: T1, inst: INST, m: 'GET', p: META, body: Buffer.alloc(0), view: { vk: 'prep', vw: [A], gen: 3 } });
    const [enc, sig] = good.split('.');
    const claims = JSON.parse(Buffer.from(enc!, 'base64url').toString());
    const forged = `${Buffer.from(JSON.stringify({ ...claims, vw: [A, B] })).toString('base64url')}.${sig}`;
    expect(await get(META, { stamp: forged })).toMatchObject({ status: 403, code: 'stamp-invalid' });
    // replay
    const once = signStamp(k1, { host: H1, tenant: T1, inst: INST, m: 'GET', p: META, body: Buffer.alloc(0), view: { vk: 'prep', vw: [A], gen: 3 } });
    expect((await get(META, { stamp: once })).status).toBe(200);
    expect(await get(META, { stamp: once })).toMatchObject({ status: 403, code: 'stamp-replayed' });
    // no stamp, or a stamp without a view (the gateway / data-plane form)
    expect(await get(META, { stamp: null })).toMatchObject({ status: 403, code: 'stamp-missing' });
    const noView = signStamp(k1, { host: H1, tenant: T1, inst: INST, m: 'GET', p: META, body: Buffer.alloc(0) });
    expect(await get(META, { stamp: noView })).toMatchObject({ status: 403, code: 'stamp-invalid' });
    // stamp for another path
    const otherPath = signStamp(k1, { host: H1, tenant: T1, inst: INST, m: 'GET', p: FILE, body: Buffer.alloc(0), view: { vk: 'prep', vw: [A], gen: 3 } });
    expect(await get(META, { stamp: otherPath })).toMatchObject({ status: 403, code: 'stamp-target-mismatch' });
    // non-registry targets
    expect(await get('/-/whoami', { stamp: null })).toMatchObject({ status: 404 });
  });

  it('REQ-EGR-005 包源对完整性不符的包文件拒绝提供', async () => {
    expect(await get('/@guling-fixture/tampered/-/tampered-1.0.0.tgz', { vw: [D] })).toMatchObject({ status: 500, code: 'integrity-mismatch-refused' });
    expect(logs.some((l) => l.event === 'package-source.integrity-mismatch')).toBe(true);
  });

  it('REQ-EGR-005 视图内同一 name@version 有两个完整性值即 409', async () => {
    expect(await get('/@guling-fixture%2Futil', { vw: [A, B] })).toMatchObject({ status: 409, code: 'name-version-conflict-in-view' });
    expect(await get('/@guling-fixture/util/-/util-1.0.0.tgz', { vw: [A, B] })).toMatchObject({ status: 409, code: 'name-version-conflict-in-view' });
    expect((await get('/@guling-fixture%2Futil', { vw: [A] })).status).toBe(200);
  });

  it('NFR-SEC-010 包源拒绝提供依赖说明不是普通范围的包', async () => {
    expect(await get('/@guling-fixture%2Fbadspec', { vw: [C] })).toMatchObject({ status: 409, code: 'non-registry-spec' });
    expect(logs.some((l) => l.event === 'package-source.non-registry-spec' && l.level === 'alert')).toBe(true);
  });

  it('REQ-EGR-005 日志只记宿主、实例、代号、路径模板与原因，并记录提供的包', () => {
    const served = logs.filter((l) => l.event === 'package-source.served');
    expect(served.some((l) => l.package === '@guling-fixture/host-tool@1.0.0' && l.instanceId === INST && l.generation === 3)).toBe(true);
    expect(JSON.stringify(logs)).not.toContain('x-guling-stamp');
  });
});

describe('REQ-KER-011 夹具存储', () => {
  it('REQ-KER-011 夹具清单与归档不符即包源启动失败', () => {
    const fx = mkdtempSync(join(TMP, 'pkgsrc-store-'));
    try {
      const pkg = packageFile('@guling-fixture/s', '1.0.0');
      const doc = { format: 1, root: '@guling-fixture/s@1.0.0', packages: [{ name: pkg.pkg.name, version: '1.0.0', integrity: pkg.pkg.integrity, file: pkg.pkg.file }], bundled: [], lockfile: '' };
      const archive = tar([{ path: 'archive.json', data: Buffer.from(JSON.stringify(doc)) }, { path: `packages/${pkg.pkg.file}`, data: pkg.bytes }]);
      const sha = sha256Hex(archive);
      writeFileSync(join(fx, `${sha}.archive`), archive);
      const manifest = (o: Record<string, unknown> = {}) => JSON.stringify({ format: 1, fixtures: { s: { sha256: sha, packages: doc.packages, profiles: ['default'], ...o } } });
      expect(new FixtureArchiveStore(fx, manifest(), 'default').size()).toBe(1);
      expect(() => new FixtureArchiveStore(fx, '{nope', 'default')).toThrow(FixtureStoreError);
      expect(() => new FixtureArchiveStore(fx, manifest({ sha256: 'f'.repeat(64) }), 'default')).toThrow(/archive missing/);
      expect(() => new FixtureArchiveStore(fx, manifest({ packages: [{ ...doc.packages[0], integrity: 'sha512-AAAA' }] }), 'default')).toThrow(/differ/);
      writeFileSync(join(fx, `${sha}.archive`), Buffer.concat([archive, Buffer.alloc(512)]));
      expect(() => new FixtureArchiveStore(fx, manifest(), 'default')).toThrow(/sha256 differs/);
    } finally {
      rmSync(fx, { recursive: true, force: true });
    }
  });
});
