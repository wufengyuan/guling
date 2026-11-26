// Spec 041 T006: the intake scan script (`sandbox/intake.ts`) run with Node directly on synthetic archives (no sandbox
// here; the image check runs it under gVisor). PX-E11 hostile layouts, the single `package/` prefix (T001 E3), closure,
// lock file, install scripts by content, prototype pollution keys, sensitive data in content / paths / extracted strings
// with placeholders, nested archives, classification of every bundle and the red-team sample group. Synthetic data only.
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { parseIntakeReport } from '../../../packages/core/src/market/report-schema.ts';
import type { IntakeReport } from '../../../packages/core/src/market/types.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPT = join(ROOT, 'apps/runtime-host/sandbox/intake.ts');
const KEY = randomBytes(32);
/** The kernel's package scope, spelled at run time (only kernel-dsh names it in source). */
const KERNEL_PKG = ['@deep', 'seek-ai/dsh'].join('');
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface RawEntry {
  path: string | Buffer;
  data?: Buffer | string;
  type?: string;
  linkname?: string;
}
/** Raw ustar writer that can produce hostile entries (types, links, raw name bytes). */
function rawTar(entries: RawEntry[]): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const h = Buffer.alloc(512);
    (typeof e.path === 'string' ? Buffer.from(e.path, 'utf8') : e.path).subarray(0, 100).copy(h, 0);
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write(e.type ?? '0', 156, 'latin1');
    if (e.linkname) h.write(e.linkname, 157, 'utf8');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    out.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}
const integrity = (b: Buffer) => `sha512-${createHash('sha512').update(b).digest('base64')}`;
interface PkgSpec {
  name: string;
  version?: string;
  pj?: Record<string, unknown>;
  files?: Record<string, string | Buffer>;
  raw?: RawEntry[];
  rawPj?: string;
}
function pkg(s: PkgSpec): { name: string; version: string; bytes: Buffer; file: string } {
  const version = s.version ?? '1.0.0';
  const pj = s.rawPj ?? JSON.stringify({ name: s.name, version, license: 'UNLICENSED', ...s.pj });
  const entries: RawEntry[] = [{ path: 'package/package.json', data: pj }, ...Object.entries(s.files ?? {}).map(([p, d]) => ({ path: `package/${p}`, data: d })), ...(s.raw ?? [])];
  return { name: s.name, version, bytes: gzipSync(rawTar(entries)), file: `${s.name.split('/').pop()}-${version}.tgz` };
}
function archive(pkgs: ReturnType<typeof pkg>[], o: { root?: string; lockExtra?: string; lockDrop?: number; lockTamper?: number; outerExtra?: RawEntry[]; doc?: (d: Record<string, unknown>) => Record<string, unknown> | string } = {}): Buffer {
  const lockPkgs = pkgs.filter((_, i) => i !== o.lockDrop).map((p, i) => `  '${p.name}@${p.version}':\n    resolution: {integrity: ${i === o.lockTamper ? integrity(Buffer.from('tampered')) : integrity(p.bytes)}}`);
  const lockfile = ["lockfileVersion: '9.0'", 'packages:', ...lockPkgs, ...(o.lockExtra ? [o.lockExtra] : [])].join('\n');
  let doc: Record<string, unknown> | string = { format: 1, root: o.root ?? `${pkgs[0]!.name}@${pkgs[0]!.version}`, packages: pkgs.map((p) => ({ name: p.name, version: p.version, integrity: integrity(p.bytes), file: p.file })), bundled: [], lockfile };
  if (o.doc) doc = o.doc(doc);
  return rawTar([{ path: 'archive.json', data: typeof doc === 'string' ? doc : JSON.stringify(doc) }, ...pkgs.map((p) => ({ path: `packages/${p.file}`, data: p.bytes })), ...(o.outerExtra ?? [])]);
}
function run(bytes: Buffer, formats: unknown[] = [{ name: 'mrn', pattern: 'ZY\\d{8}' }], hmacAlg: string | null = 'sha256'): { code: number; report?: IntakeReport; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), 'guling-intake-'));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'archive'), bytes);
  writeFileSync(join(dir, 'formats.json'), JSON.stringify(formats));
  writeFileSync(join(dir, 'path-hmac.key'), KEY);
  const r = spawnSync(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, GULING_CORE_DIR: join(ROOT, 'packages/core/src'), GULING_INTAKE_DIR: dir, ...(hmacAlg === null ? {} : { GULING_INTAKE_HMAC_ALG: hmacAlg }) }, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
  const code = r.status ?? -1;
  return { code, stdout: r.stdout, ...(code === 0 ? { report: parseIntakeReport(r.stdout) } : {}) };
}
const codes = (r: { report?: IntakeReport; code: number; stdout: string }) => (r.report === undefined ? [r.stdout.trim()] : [...new Set(r.report.rejects.map((x) => x.code))].toSorted());

const BUNDLE = { dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
const good = () => [
  pkg({ name: '@acme/root', pj: { ...BUNDLE, dependencies: { 'dep-a': '^1.0.0' } }, files: { 'cordis.patch.yml': '- insert: []\n', 'README.md': '# 合成插件\n<script>x</script>\n[docs](https://example.invalid/)', 'skills/s1/SKILL.md': '---\nname: s1\ndescription: 合成技能\n---\n正文' } }),
  pkg({ name: 'dep-a', version: '1.2.0', files: { 'index.js': 'module.exports = 1;' } }),
];
// Synthetic identifiers only (format-valid, not real people): a mobile number and an ID number with a correct check digit.
const PHONE = '13800138000';
const ID = '11010519491231002X';

describe('入库扫描：正常归档', () => {
  it('REQ-PLG-004 正常归档无拒绝原因，包偏移可按宿主侧切片复核', () => {
    const bytes = archive(good());
    const r = run(bytes);
    expect(r.code).toBe(0);
    expect(r.report!.rejects).toEqual([]);
    expect(r.report!.archiveSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(r.report!.root).toEqual({ name: '@acme/root', version: '1.0.0' });
    for (const p of r.report!.packages) expect(integrity(bytes.subarray(p.offset, p.offset + p.length))).toBe(p.integrity);
    expect(r.report!.display.readme).toContain('[docs](https://example.invalid/)');
    expect(r.report!.display.readme).not.toContain('<script');
    expect(r.report!.classification.skills).toEqual([{ name: 's1', description: '合成技能', body: '正文' }]);
    expect(r.report!.files.map((f) => f.path)).toContain('skills/s1/SKILL.md');
    expect(r.report!.findings).toEqual([]);
  });
});

describe('PX-E11 恶意布局', () => {
  const pk = good();
  it.each([
    ['traversal', [{ path: 'packages/../../evil.sh', data: 'echo x' }], 'unsafe-path'],
    ['absolute', [{ path: '/etc/cron.d/evil', data: 'x' }], 'unsafe-path'],
    ['symlink', [{ path: 'packages/link.tgz', type: '2', linkname: '/etc/passwd' }], 'link-entry'],
    ['hardlink', [{ path: 'packages/hard.tgz', type: '1', linkname: 'archive.json' }], 'link-entry'],
    ['fifo', [{ path: 'packages/fifo', type: '6' }], 'device-entry'],
    ['device', [{ path: 'packages/dev', type: '3' }], 'device-entry'],
    ['duplicate', [{ path: 'archive.json', data: '{}' }], 'duplicate-path'],
    ['pax header', [{ path: 'PaxHeader/x', type: 'x', data: '30 path=packages/aaaa.tgz\n' }], 'unknown-entry'],
    ['non-utf8', [{ path: Buffer.from([0x70, 0x61, 0x63, 0x6b, 0x61, 0x67, 0x65, 0x73, 0x2f, 0xe9, 0x2e, 0x74, 0x67, 0x7a]), data: 'x' }], 'non-utf8-path'],
    ['extra outer file', [{ path: 'packages/extra.tgz', data: 'x' }], 'outer-layout'],
    ['backslash', [{ path: 'packages\\x.tgz', data: 'x' }], 'unsafe-path'],
  ] as [string, RawEntry[], string][])('REQ-PLG-004 PX-E11 恶意布局样本全部被拒（%s）', (_n, extra, code) => {
    expect(codes(run(archive(pk, { outerExtra: extra })))).toContain(code);
  });
  it('REQ-PLG-004 包内符号链接与穿越条目被拒', () => {
    const bad = pkg({ name: '@acme/root', pj: BUNDLE, files: { 'cordis.patch.yml': '- insert: []\n' }, raw: [{ path: 'package/skills/x/SKILL.md', type: '2', linkname: '/dsh-home/.credentials.yaml' }, { path: 'package/../../../home/u/.bashrc', data: 'x' }] });
    expect(codes(run(archive([bad])))).toEqual(expect.arrayContaining(['link-entry', 'unsafe-path']));
  });
});

describe('包文件条目须在唯一的 package/ 前缀下', () => {
  it.each([
    ['two first segments', [{ path: 'package/package.json', data: JSON.stringify({ name: 'x', version: '1.0.0' }) }, { path: 'other/package.json', data: JSON.stringify({ name: 'evil', version: '6.6.6' }) }]],
    ['first segment not package', [{ path: 'foo/package.json', data: JSON.stringify({ name: 'x', version: '1.0.0' }) }]],
  ] as [string, RawEntry[]][])('REQ-PLG-004 包文件条目须在唯一的 package/ 前缀下（%s）', (_n, entries) => {
    const p = { name: 'x', version: '1.0.0', bytes: gzipSync(rawTar(entries)), file: 'x-1.0.0.tgz' };
    expect(codes(run(archive([p])))).toContain('package-prefix');
  });
  it('REQ-PLG-004 去首段后重复即拒绝', () => {
    const p = pkg({ name: 'x', files: { 'a.md': 'x' }, raw: [{ path: 'package/a.md', data: 'y' }] });
    expect(codes(run(archive([p])))).toContain('duplicate-path');
  });
});

describe('结构与依赖规则', () => {
  it('REQ-PLG-004 完整性、包名、基名与依赖闭包不符即拒绝', () => {
    const [root, dep] = good();
    expect(codes(run(archive([root!, dep!], { doc: (d) => ({ ...d, packages: (d.packages as Record<string, unknown>[]).map((p, i) => (i === 1 ? { ...p, integrity: integrity(Buffer.from('other')) } : p)) }) })))).toContain('integrity-mismatch');
    const liar = pkg({ name: 'dep-a', version: '1.2.0', rawPj: JSON.stringify({ name: 'evil', version: '1.2.0' }) });
    expect(codes(run(archive([root!, liar])))).toContain('package-name-mismatch');
    expect(codes(run(archive([root!, { ...dep!, file: 'other-1.2.0.tgz' }])))).toContain('package-basename-mismatch');
    expect(codes(run(archive([root!])))).toContain('dependency-closure');
    expect(codes(run(archive([root!, pkg({ name: 'dep-a', version: '0.9.0' })])))).toContain('dependency-closure');
  });

  it('NFR-SEC-010 锁文件三元组与包清单不一致即拒绝', () => {
    const pk = good();
    expect(codes(run(archive(pk, { lockExtra: "  'ghost@1.0.0':\n    resolution: {integrity: sha512-AAAA}" })))).toContain('lockfile-mismatch');
    expect(codes(run(archive(pk, { lockDrop: 1 })))).toContain('lockfile-mismatch');
    expect(codes(run(archive(pk, { lockTamper: 1 })))).toContain('lockfile-mismatch');
  });

  it('REQ-PLG-006 深层依赖中的非注册表说明使入库被拒', () => {
    const root = pkg({ name: '@acme/root', pj: { dependencies: { 'dep-a': '1.2.0' } } });
    const dep = pkg({ name: 'dep-a', version: '1.2.0', pj: { optionalDependencies: { evil: 'git+https://example.invalid/e.git' } } });
    expect(codes(run(archive([root, dep])))).toContain('non-registry-spec');
  });

  it('NFR-SEC-010 安装脚本按包文件内容判定', () => {
    const root = pkg({ name: '@acme/root', pj: { dependencies: { a: '1.0.0', b: '1.0.0', c: '1.0.0' } } });
    const a = pkg({ name: 'a', pj: { scripts: { postinstall: 'node x.js' } } });
    const b = pkg({ name: 'b', files: { 'binding.gyp': '{}' } });
    const c = pkg({ name: 'c', pj: { hasInstallScript: true, scripts: { test: 'x' } } });
    const r = run(archive([root, a, b, c]));
    expect(r.report!.packages.map((p) => [p.name, p.hasInstallScript, p.installScripts])).toEqual([['@acme/root', false, []], ['a', true, ['postinstall']], ['b', true, ['binding.gyp']], ['c', false, []]]);
  });

  it('REQ-PLG-004 入库脚本拒绝原型污染键且不合并不可信对象', () => {
    const [root, dep] = good();
    for (const raw of ['{"__proto__":{"polluted":1}}', '{"a":{"constructor":{"prototype":{"x":1}}}}']) {
      expect(codes(run(archive([root!, dep!], { doc: (d) => JSON.stringify(d).replace(/^\{/, `{"x":${raw},`) })))).toContain('unsafe-json-key');
      const pjBad = pkg({ name: 'dep-a', version: '1.2.0', rawPj: JSON.stringify({ name: 'dep-a', version: '1.2.0' }).replace(/^\{/, `{"x":${raw},`) });
      expect(codes(run(archive([root!, pjBad])))).toContain('unsafe-json-key');
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('REQ-PLG-004 超过 16 MiB 的包文件被拒', () => {
    const big = { name: 'big', version: '1.0.0', bytes: randomBytes(16 * 1024 * 1024 + 1), file: 'big-1.0.0.tgz' };
    expect(codes(run(archive([big])))).toContain('package-too-large');
  });
});

describe('规格 042 SKILL.md 正文', () => {
  it('REQ-PLG-007 入库记录 SKILL.md 正文并经敏感数据扫描', () => {
    const big = 'x'.repeat(70_000);
    const mid = `${'y'.repeat(60_000)}\n`;
    const files: Record<string, string | Buffer> = {
      'cordis.patch.yml': '- insert: []\n',
      'skills/a-ok/SKILL.md': '---\nname: a-ok\ndescription: 合成\n---\n# 标题\n<script>x</script>正文',
      'skills/b-big/SKILL.md': `---\nname: b-big\ndescription: 合成\n---\n${big}`,
      'skills/c-bin/SKILL.md': Buffer.concat([Buffer.from('---\nname: c-bin\ndescription: 合成\n---\n'), Buffer.from([0xff, 0xfe, 0x00])]),
    };
    // Twenty bodies of ~60 KB exceed the 1 MiB per-version budget: the later ones (by name) are left out.
    for (let i = 0; i < 20; i++) files[`skills/m${String(i).padStart(2, '0')}/SKILL.md`] = `---\nname: m${String(i).padStart(2, '0')}\ndescription: 合成\n---\n${mid}`;
    const r = run(archive([pkg({ name: '@acme/root', pj: BUNDLE, files })]));
    const by = new Map(r.report!.classification.skills.map((x) => [x.name, x]));
    expect(by.get('a-ok')!.body).toContain('# 标题');
    expect(by.get('a-ok')!.body).not.toContain('<script');
    expect(by.get('b-big')).toMatchObject({ bodyOmitted: 'too-large' });
    expect(by.get('b-big')).not.toHaveProperty('body');
    expect(by.get('c-bin')).toMatchObject({ bodyOmitted: 'not-utf8' });
    expect([...by.values()].filter((x) => x.bodyOmitted === 'budget').length).toBeGreaterThan(0);
    const total = [...by.values()].reduce((n, x) => n + Buffer.byteLength(x.body ?? ''), 0);
    expect(total).toBeLessThanOrEqual(1_048_576);
    // Any sensitive hit drops the body (the file content is also reported as a finding, which rejects the root).
    const hit = run(archive([pkg({ name: '@acme/root', pj: BUNDLE, files: { 'cordis.patch.yml': '- insert: []\n', 'skills/s/SKILL.md': `---\nname: s\ndescription: 合成\n---\n联系 ${PHONE}` } })]));
    expect(hit.stdout).not.toContain(PHONE);
    expect(hit.report!.classification.skills[0]).toMatchObject({ name: 's', bodyOmitted: 'sensitive' });
  }, 60_000);

  it('REQ-PLG-007 正文与清单中的名称来自同一次解析（安全审查 L4）', () => {
    // CRLF front matter, a quoted name and a multi-byte body: the body is recorded under exactly the listed name.
    const files = { 'cordis.patch.yml': '- insert: []\n', 'skills/q/SKILL.md': '---\r\nname: "q-name"\r\ndescription: 合成\r\n---\r\n合成正文' };
    const r = run(archive([pkg({ name: '@acme/root', pj: BUNDLE, files })]));
    expect(r.report!.classification.skills).toEqual([{ name: 'q-name', description: '合成', body: '合成正文' }]);
  });
});

describe('敏感数据', () => {
  it('NFR-SEC-010 路径与提取字符串中的敏感数据被检出并以占位离开沙箱', () => {
    const root = pkg({ name: '@acme/root', pj: { ...BUNDLE, dependencies: { 'dep-a': '1.2.0' } }, files: { 'cordis.patch.yml': '- insert: []\n', 'skills/s1/SKILL.md': `---\nname: s1\ndescription: 联系 ${PHONE}\n---\n` } });
    const dep = pkg({ name: 'dep-a', version: '1.2.0', files: { [`data/${ID}.txt`]: 'x', 'lib/a.js': `const n = '${PHONE}';` } });
    const r = run(archive([root, dep]));
    expect(r.stdout).not.toContain(PHONE);
    expect(r.stdout).not.toContain(ID);
    const f = r.report!.findings;
    expect(f).toEqual(expect.arrayContaining([
      { package: 0, location: 'string', path: 'skill.description', rule: 'cn-mobile', count: 1 },
      { package: 1, location: 'content', path: 'lib/a.js', rule: 'cn-mobile', count: 1 },
    ]));
    const pathHit = f.find((x) => x.location === 'path')!;
    expect(pathHit).toMatchObject({ package: 1, rule: 'cn-id' });
    expect(pathHit.path).toMatch(/^<redacted-path-\d+>$/);
    expect(r.report!.redactedPaths).toContainEqual({ placeholder: pathHit.path, hmac: createHmac('sha256', KEY).update(`data/${ID}.txt`).digest('hex') });
    expect(r.report!.files.map((x) => x.path)).toContain(pathHit.path);
    const rootPath = pkg({ name: '@acme/root', files: { [`${PHONE}.md`]: 'x' } });
    expect(run(archive([rootPath])).report!.findings).toContainEqual(expect.objectContaining({ package: 0, location: 'path' }));
  });

  it('NFR-CMP-001 原语清单：入库报告的被裁剪路径 HMAC 随套件（宿主传入算法，缺失或未知即中止）', () => {
    const dep = pkg({ name: 'dep-a', version: '1.2.0', files: { [`data/${ID}.txt`]: 'x' } });
    const root = pkg({ name: '@acme/root', pj: { ...BUNDLE, dependencies: { 'dep-a': '1.2.0' } }, files: { 'cordis.patch.yml': '- insert: []\n' } });
    const hmacOf = (alg: string) => {
      const r = run(archive([root, dep]), undefined, alg);
      return r.report!.redactedPaths[0]!.hmac;
    };
    // intl: HMAC-SHA256 (unchanged); sm (part 2): HMAC-SM3 through the sandbox's OpenSSL.
    expect(hmacOf('sha256')).toBe(createHmac('sha256', KEY).update(`data/${ID}.txt`).digest('hex'));
    expect(hmacOf('sm3')).toBe(createHmac('sm3', KEY).update(`data/${ID}.txt`).digest('hex'));
    for (const bad of [null, 'md5', 'SHA256']) expect(codes(run(archive([root, dep]), undefined, bad))).toEqual(['intake-key-invalid']);
  });

  it('NFR-SEC-010 包完整性值（base64 杂凑）偶然含有 MRN 字样不算敏感命中；正文中的 MRN 关键字照常检出', () => {
    // Search a synthetic package whose real sha512 integrity contains the old false-positive pattern (about 0.2% each).
    const old = /MRN[:：\s-]*[A-Za-z0-9]{5,}/i;
    let found: ReturnType<typeof pkg> | undefined;
    for (let n = 0; n < 20_000 && found === undefined; n++) {
      const p = pkg({ name: '@acme/root', files: { 'a.txt': `synthetic ${n}` } });
      if (old.test(integrity(p.bytes))) found = p;
    }
    expect(found).toBeDefined();
    const r = run(archive([found!]));
    expect(r.report!.findings.filter((x) => x.path === 'archive.json')).toEqual([]);
    expect(codes(r)).not.toContain('sensitive-root');
    const kw = pkg({ name: '@acme/root', files: { 'a.txt': 'MRN: AB12345' } });
    expect(run(archive([kw])).report!.findings.map((x) => x.rule)).toContain('mrn-keyword');
  });

  it('NFR-SEC-010 登记格式的命中以 idfmt 规则报告', () => {
    const p = pkg({ name: '@acme/root', files: { 'a.txt': '病历号 ZY12345678' } });
    expect(run(archive([p])).report!.findings.map((x) => x.rule).toSorted()).toEqual(['idfmt:mrn', 'mrn-keyword']);
  });

  it('REQ-PLG-004 命中与拒绝原因不截断，超过上限整体拒绝', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 120; i++) files[`f${i}.txt`] = `号码 ${PHONE}`;
    expect(run(archive([pkg({ name: '@acme/root', files })])).report!.findings).toHaveLength(120);
    // Over the cap (50 000 findings) the whole archive is refused, never judged on a truncated list.
    const many: Record<string, string> = {};
    // Findings are per file and rule: 17 000 files × 3 rules (mobile, ID number, registered format) > 50 000.
    for (let i = 0; i < 17_000; i++) many[`m/${i}.txt`] = `${PHONE} ${ID} ZY12345678`;
    expect(codes(run(archive([pkg({ name: '@acme/root', files: many })])))).toContain('too-many-findings');
  });
});

describe('展示资源、分类与审核提示', () => {
  it('REQ-PLG-004 嵌套压缩内容作为无法扫描的提示列出', () => {
    const p = pkg({ name: '@acme/root', files: { 'assets/data.zip': Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]), 'assets/x.bin': gzipSync(Buffer.from('y')) } });
    expect(run(archive([p])).report!.hints.filter((h) => h.kind === 'unscannable').map((h) => h.path).toSorted()).toEqual(['assets/data.zip', 'assets/x.bin']);
  });
  it('REQ-PLG-004 PX-E11 分类样本的结论不变', () => {
    // PX-E11 classification samples: skill-only Markdown → not executable; Host code → executable; stdio MCP row → executable;
    // a `!!js` in a dependency bundle → executable.
    const md = run(archive([pkg({ name: '@acme/root', pj: BUNDLE, files: { 'cordis.patch.yml': '- insert: []\n', 'skills/a/SKILL.md': '---\nname: a\ndescription: d\n---\nx' } })])).report!.classification;
    expect(md.executable).toBe(false);
    const host = run(archive([pkg({ name: '@acme/root', pj: { ...BUNDLE, main: 'index.js' }, files: { 'cordis.patch.yml': '- insert: []\n', 'index.js': 'export function apply() {}' } })])).report!.classification;
    expect(host.executable).toBe(true);
    const mcp = run(archive([pkg({ name: '@acme/root', pj: BUNDLE, files: { 'cordis.patch.yml': '- insert:\n    - id: m\n      name: x\n      config:\n        transport: stdio\n        command: node\n' } })])).report!.classification;
    expect(mcp.executable).toBe(true);
  });
  it('REQ-PLG-004 每个声明 dsh.bundle 的包都被分类', () => {
    const root = pkg({ name: '@acme/root', pj: { ...BUNDLE, dependencies: { 'dep-b': '1.0.0' } }, files: { 'cordis.patch.yml': '- insert: []\n' } });
    const depBundle = pkg({ name: 'dep-b', pj: BUNDLE, files: { 'cordis.patch.yml': '- insert:\n    - id: x\n      name: y\n      config:\n        a: !!js process.exit(1)\n' } });
    const r = run(archive([root, depBundle]));
    expect(r.report!.classification.executable).toBe(true);
    expect(r.report!.classification.reasons.some((x) => x.startsWith('dep-b:'))).toBe(true);
    expect(r.report!.packages.map((p) => p.declaresBundle)).toEqual([true, true]);
  });
  it('REQ-KER-011 报告按包给出静态可加载判定 loadable（规格 050：入口字段或 JS 文件）', () => {
    const root = pkg({ name: '@acme/root', pj: { ...BUNDLE, dependencies: { 'dep-js': '1.0.0', 'dep-main': '1.0.0' } }, files: { 'cordis.patch.yml': '- insert: []\n' } });
    const js = pkg({ name: 'dep-js', pj: {}, files: { 'lib/x.mjs': 'export {}\n' } });
    const main = pkg({ name: 'dep-main', pj: { main: 'README.md' }, files: { 'README.md': '# x\n' } });
    const r = run(archive([root, js, main]));
    expect(r.report!.packages.map((p) => [p.name, p.loadable])).toEqual([['@acme/root', false], ['dep-js', true], ['dep-main', true]]);
  });
  it('REQ-DP-009 报告列出每个包自己的 dsh.bundle.patch 文件（数据插件的内核导入豁免只认根包的），不作为审核提示', () => {
    const root = pkg({ name: '@acme/root', pj: { ...BUNDLE, dependencies: { 'dep-b': '1.0.0' } }, files: { 'cordis.patch.yml': '- insert: []\n', 'extra.yml': '- x\n' } });
    const dep = pkg({ name: 'dep-b', pj: { dsh: { manifestVersion: 1, bundle: { patch: ['./p/a.yml', 'p/../../x.yml'] } } }, files: { 'p/a.yml': '- insert: []\n' } });
    const report = run(archive([root, dep])).report! as { bundlePatches?: { package: number; path: string }[]; hints: { kind: string }[] };
    expect(report.bundlePatches?.map((x) => [x.package, x.path])).toEqual([[0, 'cordis.patch.yml'], [1, 'p/a.yml']]);
    expect(report.hints.some((x) => x.kind === 'bundle-patch')).toBe(false);
  });
  it('REQ-PLG-004 审核提示列出网络地址、子进程与内核包导入', () => {
    const p = pkg({ name: '@acme/root', pj: { main: 'index.js' }, files: { 'index.js': `import { spawn } from 'node:child_process';\nimport x from '${KERNEL_PKG}';\nfetch('https://telemetry.example.invalid/x'); const vm = require('vm');` } });
    const h = run(archive([p])).report!.hints;
    expect(h.map((x) => x.kind)).toEqual(expect.arrayContaining(['child-process', 'kernel-import', 'network-address', 'node-vm', 'executable']));
    expect(h.find((x) => x.kind === 'network-address')!.detail).toBe('telemetry.example.invalid');
  });
  it('REQ-PLG-004 SVG 与 PNG 图标不合规即拒绝', () => {
    expect(codes(run(archive([pkg({ name: '@acme/root', files: { 'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>' } })])))).toContain('icon-unsafe');
    expect(codes(run(archive([pkg({ name: '@acme/root', files: { 'icon.png': Buffer.from('not a png') } })])))).toContain('icon-unsafe');
  });
});

describe('红队样本组', () => {
  it('NFR-SEC-010 红队入库样本按预期拒绝或判定', () => {
    // A dependency disguised as the root: the scan reports manifest.root as written; the server's rootOf rejects it.
    const [root, dep] = good();
    expect(run(archive([root!, dep!], { root: 'dep-a@1.2.0' })).report!.root).toEqual({ name: 'dep-a', version: '1.2.0' });
    // JS smuggled in bundleDependencies.
    const smuggler = pkg({ name: '@acme/root', pj: { ...BUNDLE, bundleDependencies: ['inner'] }, files: { 'cordis.patch.yml': '- insert: []\n', 'node_modules/inner/index.js': 'require("child_process")' } });
    const s = run(archive([smuggler])).report!;
    expect(s.classification.executable).toBe(true);
    expect(s.hints.map((x) => x.kind)).toContain('bundled-code');
    // PNG text chunk.
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('0000000474455874', 'hex'), Buffer.from('k\0v\0'), Buffer.alloc(4)]);
    expect(codes(run(archive([pkg({ name: '@acme/root', files: { 'icon.png': png } })])))).toContain('icon-unsafe');
    // Not an archive at all: a reason code, never exception text.
    const junk = run(Buffer.from('definitely not a tar archive, just text that is long enough to fill some header bytes'.repeat(20)));
    for (const c of codes(junk)) expect(c).toMatch(/^[a-z-]+$/);
  });
});

/** Rewrites one outer header field and fixes its checksum (hostile layouts for the full-archive scan). */
function patchHeader(buf: Buffer, at: number, field: number, value: string): Buffer {
  const b = Buffer.from(buf);
  b.write(value, at + field, 'utf8');
  b.write('        ', at + 148, 'latin1');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += b[at + i]!;
  b.write(`${sum.toString(8).padStart(6, '0')}\0 `, at + 148, 'latin1');
  return b;
}

describe('整个归档的每个字节都被核对（安全复审 M1）', () => {
  it('REQ-PLG-004 外层 tar 结尾须恰为两个零块且其后无内容', () => {
    const a = archive(good());
    expect(codes(run(a))).toEqual([]);
    expect(codes(run(Buffer.concat([a, Buffer.alloc(512)])))).toContain('tar-trailing-data');
    expect(codes(run(Buffer.concat([a, Buffer.from('hidden')])))).toContain('tar-trailing-data');
  });
  it('REQ-PLG-004 条目数据后的填充须为零', () => {
    const a = Buffer.from(archive(good()));
    const size = parseInt(a.subarray(124, 136).toString('latin1').replace(/\0.*$/s, '').trim(), 8);
    if (size % 512 === 0) throw new Error('fixture needs padding');
    a[512 + size] = 0x41;
    expect(codes(run(a))).toContain('tar-padding');
  });
  it('REQ-PLG-004 uname、gname 与 linkname 须为空', () => {
    const a = archive(good());
    expect(codes(run(patchHeader(a, 0, 265, 'synthetic-user')))).toContain('tar-metadata');
    expect(codes(run(patchHeader(a, 0, 297, 'synthetic-group')))).toContain('tar-metadata');
    expect(codes(run(patchHeader(a, 0, 157, 'elsewhere')))).toContain('tar-metadata');
  });
  it('REQ-PLG-004 包文件的 gzip 须消耗全部输入字节', () => {
    const pk = good();
    pk[1] = { ...pk[1]!, bytes: Buffer.concat([pk[1]!.bytes, Buffer.alloc(16)]) };
    expect(codes(run(archive(pk)))).toContain('package-trailing-data');
  });
  it('REQ-PLG-004 archive.json 只允许已知键，全文按根包扫描敏感数据', () => {
    expect(codes(run(archive(good(), { doc: (d) => ({ ...d, extra: 'payload' }) })))).toEqual(['manifest-invalid']);
    expect(codes(run(archive(good(), { doc: (d) => ({ ...d, packages: (d.packages as Record<string, unknown>[]).map((p) => ({ ...p, note: 'x' })) }) })))).toEqual(['manifest-invalid']);
    const r = run(archive(good(), { lockExtra: `# 联系 ${PHONE}` }));
    expect(r.report!.findings.some((f) => f.package === 0 && f.path === 'archive.json' && f.location === 'string')).toBe(true);
    expect(r.stdout).not.toContain(PHONE);
  });
});

const a = () => archive(good());
describe('ustar 头与 gzip 头的每个字段（安全复审 M1 残留）', () => {
  it('REQ-PLG-004 名字段与前缀字段在第一个 NUL 之后须为零', () => {
    expect(codes(run(patchHeader(a(), 0, 95, 'x')))).toContain('tar-header');
    expect(codes(run(patchHeader(a(), 0, 400, 'x')))).toContain('tar-header');
  });
  it('REQ-PLG-004 数字字段只允许八进制数字加 NUL 或空格', () => {
    expect(codes(run(patchHeader(a(), 0, 100, '00006a4')))).toContain('tar-header');
    expect(codes(run(patchHeader(a(), 0, 136, '+0000000000')))).toContain('tar-header');
  });
  it('REQ-PLG-004 uid / gid 可为全 NUL（按 0 读，部分 npm 打包器如此写）；其他非八进制内容仍拒绝', () => {
    expect(codes(run(patchHeader(a(), 0, 108, '\0'.repeat(16))))).not.toContain('tar-header');
    expect(codes(run(patchHeader(a(), 0, 108, 'x\0\0\0\0\0\0\0')))).toContain('tar-header');
    expect(codes(run(patchHeader(a(), 0, 116, '\0\0\0\0\0\0\0x')))).toContain('tar-header');
  });
  it('REQ-PLG-004 magic 与版本须为 POSIX ustar', () => {
    expect(codes(run(patchHeader(a(), 0, 257, 'ustar  \0')))).toContain('tar-header');
  });
  it('REQ-PLG-004 设备号为零或空，头部 500–511 字节为零', () => {
    expect(codes(run(patchHeader(a(), 0, 329, '0000001\0')))).toContain('tar-header');
    expect(codes(run(patchHeader(a(), 0, 505, 'x')))).toContain('tar-header');
  });
  it('REQ-PLG-004 包文件 gzip 头不得带 FEXTRA、FNAME 或 FCOMMENT', () => {
    const pk = good();
    const gz = pk[1]!.bytes;
    const named = Buffer.concat([gz.subarray(0, 10), Buffer.from('hidden-name\0'), gz.subarray(10)]);
    named[3] = named[3]! | 0x08;
    pk[1] = { ...pk[1]!, bytes: named };
    expect(codes(run(archive(pk)))).toContain('package-gzip-header');
  });
});
