// Spec 041 T012 (AC20): `pack` against a local synthetic registry (in-process HTTP server, no network): deterministic
// archive, public registry records equal to the registry's dist.integrity, non-registry specs and tampered tarballs
// refused; `market:vulndb import` accepts only the expected regular files. Synthetic packages only.
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gzipFixed, integrityOf, readArchive, tar } from '@guling/core';
import { ArchiveBuildError, archiveBytes, packFiles, resolveClosure, satisfies } from '@guling/core/archive-build';
import { importVulndb, packFromRegistry, VulndbRejected } from '../src/index.ts';

const REPO = resolve(import.meta.dirname, '../../..');
const tmp = mkdtempSync(join(REPO, '.tmp', 'plugin-archive-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const tgz = (name: string, version: string, pj: Record<string, unknown> = {}, files: Record<string, string> = {}) =>
  gzipFixed(tar([{ path: 'package/package.json', data: Buffer.from(JSON.stringify({ name, version, license: 'UNLICENSED', ...pj })) }, ...Object.entries(files).map(([p, d]) => ({ path: `package/${p}`, data: Buffer.from(d) }))]));

interface Pub {
  bytes: Buffer;
  integrity?: string;
}
const registry: Record<string, Record<string, Pub>> = {
  '@acme/root': { '1.0.0': { bytes: tgz('@acme/root', '1.0.0', { dependencies: { 'dep-a': '^1.0.0' }, dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } }, { 'cordis.patch.yml': '- insert: []\n' }) } },
  'dep-a': { '1.0.0': { bytes: tgz('dep-a', '1.0.0') }, '1.2.0': { bytes: tgz('dep-a', '1.2.0', { dependencies: { 'dep-b': '~2.0.0' } }) }, '2.0.0': { bytes: tgz('dep-a', '2.0.0') } },
  'dep-b': { '2.0.1': { bytes: tgz('dep-b', '2.0.1') } },
  '@acme/git': { '1.0.0': { bytes: tgz('@acme/git', '1.0.0', { dependencies: { x: 'github:a/b' } }) } },
  '@acme/tampered': { '1.0.0': { bytes: tgz('@acme/tampered', '1.0.0'), integrity: integrityOf(Buffer.from('other')) } },
  '@acme/peer': { '1.0.0': { bytes: tgz('@acme/peer', '1.0.0', { peerDependencies: { 'dep-b': '~2.0.0' } }) } },
};
let server: Server;
let url = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    const u = decodeURIComponent(req.url ?? '/');
    const tb = /^\/tarballs\/(.+)\/(\d[^/]*)\.tgz$/.exec(u);
    if (tb) {
      const p = registry[tb[1]!]?.[tb[2]!];
      return void (p ? res.writeHead(200).end(p.bytes) : res.writeHead(404).end());
    }
    const name = u.slice(1);
    const versions = registry[name];
    if (!versions) return void res.writeHead(404).end('{}');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name, versions: Object.fromEntries(Object.entries(versions).map(([v, p]) => [v, { name, version: v, dist: { tarball: `${url}/tarballs/${name}/${v}.tgz`, integrity: p.integrity ?? integrityOf(p.bytes) } }])) }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('域外打包（AC20）', () => {
  it('REQ-PLG-006 打包命令对同一输入得到同一杂凑并写出公共注册表记录', async () => {
    const a = await packFromRegistry('@acme/root@1.0.0', { registry: url });
    const b = await packFromRegistry('@acme/root@1.0.0', { registry: url });
    expect(a.sha256).toBe(b.sha256);
    expect(a.bytes.equals(b.bytes)).toBe(true);
    const { doc } = readArchive(a.bytes);
    expect(doc.root).toBe('@acme/root@1.0.0');
    // ^1.0.0 picks the highest 1.x (1.2.0), which brings dep-b ~2.0.0.
    expect(doc.packages.map((p) => `${p.name}@${p.version}`)).toEqual(['@acme/root@1.0.0', 'dep-a@1.2.0', 'dep-b@2.0.1']);
    expect(a.records).toEqual(doc.packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity })));
    expect(a.records.find((r) => r.name === 'dep-b')!.integrity).toBe(integrityOf(registry['dep-b']!['2.0.1']!.bytes));
    expect(doc.lockfile).toContain(`'dep-a@1.2.0':`);
  });

  it('REQ-PLG-006 非注册表依赖说明与完整性不符的包被拒', async () => {
    await expect(packFromRegistry('@acme/git@1.0.0', { registry: url })).rejects.toThrow(/non-registry/);
    await expect(packFromRegistry('@acme/tampered@1.0.0', { registry: url })).rejects.toThrow(/integrity/);
    await expect(packFromRegistry('@acme/root@^1.0.0', { registry: url })).rejects.toThrow(/exact/);
  });
});

const rawTar = (entries: { name: string; data?: string; type?: string; linkname?: string }[]) => {
  const out: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 'utf8');
    h.write('0000644\0', 100, 'latin1');
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write(e.type ?? '0', 156, 'latin1');
    if (e.linkname) h.write(e.linkname, 157, 'utf8');
    h.write('ustar\0', 257, 'latin1');
    let sum = 0;
    for (const x of h) sum += x;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    out.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
};
const file = (name: string, bytes: Buffer) => {
  const p = join(tmp, name);
  writeFileSync(p, bytes);
  return p;
};

describe('离线漏洞库导入（AC8，R123）', () => {
  const meta = JSON.stringify({ Version: 2, UpdatedAt: '2026-11-18T00:00:00Z' });

  it('NFR-SEC-010 漏洞库导入只接受预期的常规文件', async () => {
    const dest = mkdtempSync(join(tmp, 'vdb-'));
    const ok = await importVulndb(file('ok.tar.gz', gzipSync(rawTar([{ name: 'trivy.db', data: 'synthetic-db' }, { name: 'metadata.json', data: meta }]))), dest);
    expect(ok.updatedAt.toISOString()).toBe('2026-11-18T00:00:00.000Z');
    expect(readFileSync(join(dest, 'db/trivy.db'), 'utf8')).toBe('synthetic-db');
    for (const [label, entries] of [
      ['link', [{ name: 'trivy.db', type: '2', linkname: '/etc/passwd' }, { name: 'metadata.json', data: meta }]],
      ['extra file', [{ name: 'trivy.db', data: 'x' }, { name: 'metadata.json', data: meta }, { name: 'evil.sh', data: 'x' }]],
      ['traversal', [{ name: '../trivy.db', data: 'x' }, { name: 'metadata.json', data: meta }]],
      ['directory', [{ name: 'db/', type: '5' }, { name: 'trivy.db', data: 'x' }, { name: 'metadata.json', data: meta }]],
      ['missing', [{ name: 'trivy.db', data: 'x' }]],
      ['no UpdatedAt', [{ name: 'trivy.db', data: 'x' }, { name: 'metadata.json', data: '{}' }]],
    ] as const) {
      const d = mkdtempSync(join(tmp, 'vdb-bad-'));
      await expect(importVulndb(file(`${label}.tar`, rawTar([...entries])), d), label).rejects.toBeInstanceOf(VulndbRejected);
      expect(existsSync(join(d, 'db/trivy.db')), label).toBe(false);
    }
  });
});

describe('规格 043 T006 打包逻辑在 core（archive-build.ts）', () => {
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this test
  const rootOf = (deps: Record<string, string>, peers: Record<string, string> = {}) => packFiles({ name: '@acme/authored', version: '1.0.0', dependencies: deps, peerDependencies: peers, dsh: { bundle: { patch: './p.yml' } } }, [{ path: 'package.json', data: Buffer.from('{}') }, { path: 'p.yml', data: Buffer.from('[]\n') }]);
  it('REQ-PLG-005 同一输入同一杂凑；依赖只认精确、^ 与 ~ 范围并取最高满足者，按 dist.integrity 核对', async () => {
    const root = rootOf({ 'dep-a': '^1.0.0' });
    const deps = await resolveClosure(root, { registry: url, fetch });
    expect(deps.map((d) => `${d.name}@${d.version}`)).toEqual(['dep-a@1.2.0', 'dep-b@2.0.1']);
    const a = archiveBytes(root, deps);
    const b = archiveBytes(rootOf({ 'dep-a': '^1.0.0' }), await resolveClosure(rootOf({ 'dep-a': '^1.0.0' }), { registry: url, fetch }));
    expect(a.sha256).toBe(b.sha256);
    expect(satisfies('1.2.0', '~1.2.0')).toBe(true);
    expect(() => satisfies('1.2.0', '>=1.0.0')).toThrow(ArchiveBuildError);
  });

  it('REQ-PLG-005 不在视图中的依赖一并列出名称，非注册表依赖说明与完整性不符即拒绝，peer 须由闭包满足', async () => {
    const missing = await resolveClosure(rootOf({ 'not-there': '^1.0.0', 'dep-a': '^9.0.0' }), { registry: url, fetch }).catch((e: unknown) => e as ArchiveBuildError);
    expect(missing).toMatchObject({ code: 'pack-dependency-unavailable', items: ['dep-a@^9.0.0', 'not-there@^1.0.0'] });
    await expect(resolveClosure(rootOf({ x: 'github:a/b' }), { registry: url, fetch })).rejects.toMatchObject({ code: 'non-registry-spec' });
    await expect(resolveClosure(rootOf({ '@acme/tampered': '1.0.0' }), { registry: url, fetch })).rejects.toMatchObject({ code: 'pack-failed' });
    await expect(resolveClosure(rootOf({ '@acme/peer': '1.0.0' }), { registry: url, fetch, checkPeers: true })).rejects.toMatchObject({ code: 'pack-peer-unsatisfied', items: ['dep-b@~2.0.0'] });
    expect(await resolveClosure(rootOf({ '@acme/peer': '1.0.0', 'dep-b': '~2.0.0' }), { registry: url, fetch, checkPeers: true })).toHaveLength(2);
  });
});
