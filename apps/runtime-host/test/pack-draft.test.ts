// Spec 043 AC7 (T007): the packing sandbox script outside gVisor — the walk never follows a link (planted links to a kernel
// home, a host path, another instance and `../..`; a link in the middle of the target path; a directory swapped for a link
// during the walk), hard links / FIFOs / devices are special files, package.json is a regular single-link file, excluded
// directories, forbidden names (case-insensitive) and magic numbers, the `files` subset, limits, dependencies only from a
// stand-in author view with missing names listed, determinism, and a failure that only ever prints a code and names.
// Synthetic data only.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, renameSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gzipFixed, integrityOf, readArchive, tar, untar } from '../../../packages/core/src/dsh-plugins/archive.ts';
import { gunzipSync } from 'node:zlib';
import { failureLine, forbiddenContent, forbiddenName, hooks, SNIFF_BYTES, packDraft, parsePackShape, PackError, walkPlugin } from '../sandbox/pack-draft.ts';

const REPO = resolve(import.meta.dirname, '../../..');
const CORE = join(REPO, 'packages/core/src');
const SCRIPT = join(REPO, 'apps/runtime-host/sandbox/pack-draft.ts');
const SHAPE = { bundleKey: ['dsh', 'bundle'] };
const LIMITS = { files: 5000, bytes: 16 * 1024 * 1024 };
const PHONE = '13800138000'; // synthetic

const tgz = (name: string, version: string, pj: Record<string, unknown> = {}) => gzipFixed(tar([{ path: 'package/package.json', data: Buffer.from(JSON.stringify({ name, version, ...pj })) }, { path: 'package/index.js', data: Buffer.from('export const x = 1;\n') }]));
const view: Record<string, Record<string, Buffer>> = { '@guling-fixture/mcp-util': { '1.0.0': tgz('@guling-fixture/mcp-util', '1.0.0'), '1.1.0': tgz('@guling-fixture/mcp-util', '1.1.0') } };
let server: Server;
let registry = '';
const hits: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    const u = decodeURIComponent(req.url ?? '/');
    hits.push(u);
    const tb = /^\/t\/(.+)\/(\d[^/]*)\.tgz$/.exec(u);
    if (tb) {
      const b = view[tb[1]!]?.[tb[2]!];
      return void (b ? res.writeHead(200).end(b) : res.writeHead(404).end());
    }
    const versions = view[u.slice(1)];
    if (!versions) return void res.writeHead(404).end('{}');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: u.slice(1), versions: Object.fromEntries(Object.entries(versions).map(([v, b]) => [v, { name: u.slice(1), version: v, dist: { tarball: `${registry}t/${u.slice(1)}/${v}.tgz`, integrity: integrityOf(b) } }])) }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  registry = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
/** A workspace with one plugin at `plugins/echo` (and an outside directory standing for other instances / kernel homes). */
function workspace(o: { manifest?: Record<string, unknown>; files?: Record<string, string | Buffer> } = {}) {
  const top = mkdtempSync(join(tmpdir(), 'p043-pack-'));
  roots.push(top);
  const ws = join(top, 'ws');
  const outside = join(top, 'other-instance', 'dsh-home');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'secret.txt'), 'sentinel-other-instance');
  const dir = join(ws, 'plugins', 'echo');
  mkdirSync(join(dir, 'skills', 'notes'), { recursive: true });
  const manifest = o.manifest ?? { name: '@guling-e2e/authored-echo', version: '1.0.0', type: 'module', dependencies: { '@guling-fixture/mcp-util': '^1.0.0' }, dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  const files = o.files ?? { 'index.js': 'export function apply() {}\n', 'cordis.patch.yml': '- insert: []\n', 'skills/notes/SKILL.md': '---\nname: notes\ndescription: synthetic\n---\nbody\n' };
  for (const [p, d] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), d);
  }
  return { top, ws, dir, outside };
}
const pack = (ws: string, dir = 'plugins/echo', limits = LIMITS) => packDraft(dir, limits, SHAPE, { root: ws, registry, coreDir: CORE });
/** The script as a child process (async: the in-process stand-in registry must keep answering). */
const runScript = (env: Record<string, string>) => new Promise<{ status: number | null; stdout: Buffer; stderr: Buffer }>((done) => {
  const c = spawn(process.execPath, [SCRIPT, 'plugins/echo', '5000', String(LIMITS.bytes)], { env: { PATH: process.env.PATH ?? '', GULING_CORE_DIR: CORE, GULING_PACK_REGISTRY: registry, ...env } });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  c.stdout.on('data', (b: Buffer) => out.push(b));
  c.stderr.on('data', (b: Buffer) => err.push(b));
  c.on('close', (status) => done({ status, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
});
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(PackError);
    return error as PackError;
  }
  throw new Error('expected a refusal');
};

describe('规格 043 AC7 打包沙箱脚本（单元）', () => {
  it('REQ-PLG-005 打包拒绝工作区中的符号链接、硬链接与特殊文件且不读到工作区以外', async () => {
    for (const [label, target] of [['kernel home', 'outside'], ['host path', '/etc'], ['parent', '../../..']] as const) {
      const w = workspace();
      symlinkSync(target === 'outside' ? w.outside : target, join(w.dir, 'leak'));
      expect((await refused(pack(w.ws))).code, label).toBe('pack-special-file');
    }
    // a file link
    const f = workspace();
    symlinkSync(join(f.outside, 'secret.txt'), join(f.dir, 'secret.txt'));
    expect((await refused(pack(f.ws))).items).toEqual(['secret.txt']);
    // a hard link (link count 2)
    const h = workspace();
    linkSync(join(h.dir, 'index.js'), join(h.dir, 'index-copy.js'));
    expect((await refused(pack(h.ws))).code).toBe('pack-special-file');
    // package.json with two links
    const pj = workspace();
    linkSync(join(pj.dir, 'package.json'), join(pj.top, 'pj-link.json'));
    expect((await refused(pack(pj.ws))).items).toEqual(['package.json']);
    // a FIFO
    const fifo = workspace();
    if (spawnSync('mkfifo', [join(fifo.dir, 'pipe')]).status === 0) expect((await refused(pack(fifo.ws))).code).toBe('pack-special-file');
    // a link in the middle of the target path
    const mid = workspace();
    renameSync(join(mid.ws, 'plugins'), join(mid.top, 'real-plugins'));
    symlinkSync(join(mid.top, 'real-plugins'), join(mid.ws, 'plugins'));
    expect((await refused(pack(mid.ws))).code).toBe('pack-special-file');
    // a directory swapped for a link during the walk
    const swap = workspace();
    hooks.beforeOpen = (rel) => {
      if (rel === 'notes' || rel.endsWith('skills/notes') || rel === 'skills/notes/SKILL.md') {
        hooks.beforeOpen = undefined;
        renameSync(join(swap.dir, 'skills'), join(swap.top, 'moved-skills'));
        symlinkSync(swap.outside, join(swap.dir, 'skills'));
      }
    };
    try {
      expect(['pack-path-invalid', 'pack-special-file']).toContain((await refused(pack(swap.ws))).code);
    } finally {
      hooks.beforeOpen = undefined;
    }
    // the stand-in for other instances was never read: no sentinel anywhere in a successful archive either
    const ok = workspace();
    expect((await pack(ok.ws)).includes(Buffer.from('sentinel-other-instance'))).toBe(false);
  });

  it('REQ-PLG-005 打包排除 node_modules 与 .git，拒绝凭据、数据、文档与压缩容器文件且不区分大小写', async () => {
    const w = workspace();
    mkdirSync(join(w.dir, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(w.dir, 'node_modules', 'x', 'data.csv'), 'a,b\n');
    mkdirSync(join(w.dir, '.git'), { recursive: true });
    writeFileSync(join(w.dir, '.git', 'config'), '[core]\n');
    mkdirSync(join(w.dir, '.guling-quarantine-1'), { recursive: true });
    writeFileSync(join(w.dir, '.guling-quarantine-1', 'AGENTS.md'), 'x');
    const doc = readArchive(await pack(w.ws));
    expect(doc.doc.packages.map((p) => p.name)).toEqual(['@guling-e2e/authored-echo', '@guling-fixture/mcp-util']);
    for (const [name, data] of [
      ['records.CSV', 'a,b\n'], ['report.PDF', 'x'], ['blob', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0])], ['doc-noext', Buffer.from('%PDF-1.7\n')], ['rows.jsonl', '{}\n'],
      ['scan', Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), Buffer.alloc(8)])], ['dump.SQL', 'select 1;'], ['model.pkl', 'x'], ['.env.local', 'K=V'], ['id_rsa', 'x'], ['ole', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
    ] as const) {
      const x = workspace();
      writeFileSync(join(x.dir, name), data);
      const e = await refused(pack(x.ws));
      expect(e.code, name).toBe('pack-forbidden-file');
      expect(e.items, name).toEqual([name]);
    }
    expect(forbiddenName('Data.XLSX')).toBe(true);
    expect(forbiddenName('index.js')).toBe(false);
    expect(forbiddenContent(Buffer.from([0x1f, 0x8b, 8]))).toBe(true);
    expect(forbiddenContent(Buffer.from('export'))).toBe(false);
  });

  it('REQ-PLG-005 打包按文件头识别 SQLite、tar、Parquet 与 HDF5，拒绝更多凭据文件名（安全审查 L4）', async () => {
    const tarHead = Buffer.alloc(512);
    tarHead.write('synthetic.txt', 0, 'latin1');
    tarHead.write('ustar', 257, 'latin1');
    const gnuTar = Buffer.from(tarHead);
    gnuTar.write('ustar  \u0000', 257, 'latin1');
    for (const [name, data] of [
      ['cache-noext', Buffer.concat([Buffer.from('SQLite format 3\u0000', 'latin1'), Buffer.alloc(84)])],
      ['bundle-noext', tarHead], ['gnu-noext', gnuTar],
      ['table-noext', Buffer.concat([Buffer.from('PAR1'), Buffer.alloc(16)])],
      ['arrays-noext', Buffer.concat([Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])],
      ['.netrc', 'machine x'], ['.PGPASS', 'h:1:d:u:p'], ['.git-credentials', 'x'], ['id_ecdsa', 'x'], ['id_dsa.pub', 'x'],
      ['store.JKS', 'x'], ['app.keystore', 'x'], ['vault.kdbx', 'x'],
    ] as const) {
      expect(forbiddenName(name) || forbiddenContent(Buffer.from(data).subarray(0, SNIFF_BYTES)), name).toBe(true);
      const x = workspace();
      writeFileSync(join(x.dir, name), data);
      const e = await refused(pack(x.ws));
      expect(e.code, name).toBe('pack-forbidden-file');
      expect(e.items, name).toEqual([name]);
    }
    expect(SNIFF_BYTES).toBe(262);
    // a short text file mentioning the words is not a match
    expect(forbiddenContent(Buffer.from('SQLite format notes; ustar; PAR'))).toBe(false);
  });

  it('REQ-PLG-005 files 字段只收录所列目录与文件，通配即拒绝；package.json 须声明插件标记；上限', async () => {
    const w = workspace({ manifest: { name: '@guling-e2e/authored-echo', version: '1.0.0', files: ['index.js', 'skills/'], dependencies: {}, dsh: { bundle: { patch: './cordis.patch.yml' } } }, files: { 'index.js': 'x', 'skills/notes/SKILL.md': 'y', 'unlisted.csv': 'a,b', 'cordis.patch.yml': '[]' } });
    const root = readArchive(await pack(w.ws));
    expect(root.doc.packages).toHaveLength(1);
    for (const files of [['*.js'], ['locale/**/*.json'], ['locale/*.{json,yml}'], ['locale/?.json'], ['!locale/*.json'], ['locale/*/x.json'], ['../*.json']]) {
      const glob = workspace({ manifest: { name: '@guling-e2e/g', version: '1.0.0', files, dsh: { bundle: {} } } });
      expect((await refused(pack(glob.ws))).code, files[0]).toBe('pack-files-unsupported');
    }
    // 2026-11-27: the DSH template's one wildcard form `<dir>/*<suffix>` (files directly in the directory only)
    const tpl = workspace({ manifest: { name: '@guling-e2e/authored-echo', version: '1.0.0', files: ['index.js', 'cordis.patch.yml', 'locale/*.json'], dependencies: {}, dsh: { bundle: { patch: './cordis.patch.yml' } } }, files: { 'index.js': 'x', 'cordis.patch.yml': '[]', 'locale/en.json': '{}', 'locale/zh.json': '{}', 'locale/notes.txt': 'n', 'locale/deep/x.json': '{}' } });
    const tplArchive = readArchive(await pack(tpl.ws));
    const listed = untar(gunzipSync(tplArchive.files.get(`packages/${tplArchive.doc.packages[0]!.file}`)!)).map((e) => e.path).toSorted();
    expect(listed).toEqual(['package/cordis.patch.yml', 'package/index.js', 'package/locale/en.json', 'package/locale/zh.json', 'package/package.json']);
    const notPlugin = workspace({ manifest: { name: '@guling-e2e/n', version: '1.0.0' } });
    expect((await refused(pack(notPlugin.ws))).code).toBe('pack-not-a-plugin');
    const proto = workspace();
    writeFileSync(join(proto.dir, 'package.json'), '{"name":"@guling-e2e/p","version":"1.0.0","__proto__":{"x":1},"dsh":{"bundle":{}}}');
    expect((await refused(pack(proto.ws))).code).toBe('pack-manifest-invalid');
    const many = workspace();
    expect((await refused(pack(many.ws, 'plugins/echo', { files: 2, bytes: LIMITS.bytes }))).code).toBe('pack-too-large');
    expect((await refused(pack(many.ws, 'plugins/echo', { files: 100, bytes: 10 }))).code).toBe('pack-too-large');
    // A draft directory that does not exist (e.g. lost with an instance's workspace) is named as such.
    expect(await refused(pack(many.ws, 'plugins/missing'))).toMatchObject({ code: 'pack-dir-missing', items: ['plugins/missing'] });
    expect(await refused(pack(many.ws, 'gone/echo'))).toMatchObject({ code: 'pack-dir-missing', items: ['gone'] });
  });

  it('REQ-PLG-005 依赖只从作者视图解析，不在视图中的依赖使打包失败并列出名称', async () => {
    hits.length = 0;
    const w = workspace();
    const a = readArchive(await pack(w.ws));
    expect(a.doc.packages.find((p) => p.name === '@guling-fixture/mcp-util')?.version).toBe('1.1.0');
    expect(hits.every((h) => h.startsWith('/@guling-fixture/mcp-util') || h.startsWith('/t/@guling-fixture/mcp-util'))).toBe(true);
    const missing = workspace({ manifest: { name: '@guling-e2e/m', version: '1.0.0', dependencies: { '@guling-x/absent': '^2.0.0', '@guling-fixture/mcp-util': '^3.0.0' }, devDependencies: { vitest: '9.9.9' }, dsh: { bundle: {} } } });
    const e = await refused(pack(missing.ws));
    expect(e).toMatchObject({ code: 'pack-dependency-unavailable', items: ['@guling-fixture/mcp-util@^3.0.0', '@guling-x/absent@^2.0.0'] });
    const peer = workspace({ manifest: { name: '@guling-e2e/p', version: '1.0.0', peerDependencies: { '@guling-x/host': '^1.0.0' }, dsh: { bundle: {} } } });
    expect(await refused(pack(peer.ws))).toMatchObject({ code: 'pack-peer-unsatisfied', items: ['@guling-x/host@^1.0.0'] });
    const git = workspace({ manifest: { name: '@guling-e2e/q', version: '1.0.0', dependencies: { x: 'github:a/b' }, dsh: { bundle: {} } } });
    expect((await refused(pack(git.ws))).code).toBe('pack-dependency-unavailable');
  });

  it('REQ-PLG-005 同一工作区目录两次打包得到同一杂凑', async () => {
    const w = workspace();
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this test
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    expect(sha(await pack(w.ws))).toBe(sha(await pack(w.ws)));
  });

  it('REQ-PLG-005 路径中的双向控制与零宽字符被拒', async () => {
    for (const bad of ['plugins/ec‮ho', 'plugins/e​cho', '../x', 'plugins//echo', '']) expect((await refused(pack(workspace().ws, bad))).code, JSON.stringify(bad)).toBe('pack-path-invalid');
    const w = workspace();
    writeFileSync(join(w.dir, 'a⁦b.js'), 'x');
    expect((await refused(pack(w.ws))).code).toBe('pack-path-invalid');
  });

  it('NFR-SEC-010 失败只输出原因码与清单，脚本经 stdout 交出归档或一行 JSON；标记键取自 PACK_SHAPE', async () => {
    const w = workspace({ files: { 'index.js': `const phone = '${PHONE}';\n`, [`notes-${PHONE}.csv`]: 'a,b' } });
    const r = await runScript({ GULING_PACK_ROOT: w.ws, PACK_SHAPE: JSON.stringify(SHAPE) });
    expect(r.status).toBe(2);
    const line = r.stdout.toString('utf8');
    expect(JSON.parse(line)).toEqual({ code: 'pack-forbidden-file', items: [`notes-${PHONE}.csv`] });
    // file contents never appear (the name is the server's to check before showing, AC8)
    expect(line).not.toContain("const phone");
    expect(r.stderr.toString('utf8')).toBe('');
    const ok = workspace();
    const s = await runScript({ GULING_PACK_ROOT: ok.ws, PACK_SHAPE: JSON.stringify(SHAPE) });
    expect(s.status).toBe(0);
    expect(readArchive(s.stdout).doc.root).toBe('@guling-e2e/authored-echo@1.0.0');
    // a different shape: the marker key comes only from PACK_SHAPE
    const other = await runScript({ GULING_PACK_ROOT: ok.ws, PACK_SHAPE: JSON.stringify({ bundleKey: ['other', 'marker'] }) });
    expect(JSON.parse(other.stdout.toString('utf8'))).toEqual({ code: 'pack-not-a-plugin', items: [] });
    expect(() => parsePackShape('{"bundleKey":["../x"]}')).toThrow(PackError);
    expect(JSON.parse(failureLine(new Error(`boom ${PHONE}`)))).toEqual({ code: 'pack-failed', items: [] });
    expect(JSON.parse(failureLine(new PackError('pack-forbidden-file', ['x'.repeat(2000)]))).items[0]).toHaveLength(512);
  });

  it('REQ-PLG-005 走查只在目标目录内', () => {
    const w = workspace();
    const r = walkPlugin(w.ws, 'plugins/echo', SHAPE, LIMITS);
    expect(r.files.map((f) => f.path)).toEqual(['cordis.patch.yml', 'index.js', 'package.json', 'skills/notes/SKILL.md']);
  });
});
