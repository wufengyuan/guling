// PX-E11 + ADR-0047 intake (NOT product): plugin archives, intake in a network-less preparation sandbox, the
// package-source view scoped by archive hashes, `name@version` collisions, lockfile = union of archive lockfiles
// (with a shared dependency and a version-range case), integrity, build scripts (default refused, approved builds in
// a network-cut sandbox), reference preparation, deterministic hashes and the static executable classification.
// Run from experiments/: node px-gates-b/e11.ts -> .tmp/px-gates-b/e11.json, e11-archives.json
import { cpSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { personalPatch, providerPatch, px } from '../px-gates/lib.ts';
import { buildArchive, collisions, loadTarball, startPkgSource, sha256, type ArchiveRow, type PackageFile, type PkgSource } from './market.ts';
import { DSH, GULING, lockPackages, OUT, REG, save, sbx, sh } from './lib-b.ts';

const out: Record<string, any> = { date: new Date().toISOString() };
process.on('uncaughtException', (e) => { out.error = String(e?.stack ?? e); save('e11.json', out); console.log('ERROR', out.error.slice(0, 600)); process.exit(1); });
const PK = join(OUT, 'pkgs'); const SRC = join(OUT, 'src'); const AR = join(OUT, 'archives');
// AR is bind-mounted into the host container: empty it, never replace the directory.
rmSync(PK, { recursive: true, force: true }); rmSync(SRC, { recursive: true, force: true }); mkdirSync(AR, { recursive: true }); for (const f of globSync(join(AR, '*'))) rmSync(f, { force: true });
for (const d of [PK, SRC, AR]) mkdirSync(d, { recursive: true });
const FIX = join(GULING, 'experiments/px-gates-b/fixtures');
const PNPM = join(GULING, 'node_modules/.pnpm');
const pack = (dir: string) => { const f = execFileSync('npm', ['pack', dir, '--ignore-scripts', '--silent', '--cache', join(OUT, 'npm-cache'), '--pack-destination', PK], { encoding: 'utf8' }).trim().split('\n').pop()!; return join(PK, f); };
const storeDir = (name: string, ver: string) => globSync(join(PNPM, `${name.replace('/', '+')}@${ver}*`, 'node_modules', name))[0]!;

// ---- 1. package tarballs ----
const T = Date.now();
const tpl = globSync(join(PNPM, '@deepseek-ai+dsh-agent-preset@0*/node_modules/@deepseek-ai/dsh-agent-preset/skills/cordis-plugin-development/templates/mcp'))[0]!;
const tplDir = join(SRC, 'tpl-mcp'); cpSync(tpl, tplDir, { recursive: true });
const tplPj = JSON.parse(readFileSync(join(tplDir, 'package.json'), 'utf8'));
Object.assign(tplPj, { name: '@guling-exp/tpl-mcp', private: undefined, description: 'Official DSH MCP template (dsh-agent-preset templates/mcp) with a common dependency (PX-E11).', dependencies: { zod: '^4.1.0' } });
writeFileSync(join(tplDir, 'package.json'), JSON.stringify(tplPj, null, 2));
const mk = (name: string, files: Record<string, string | Buffer>, pj: Record<string, unknown> = {}) => {
  const d = join(SRC, name.split('/')[1]!); mkdirSync(d, { recursive: true });
  for (const [f, c] of Object.entries(files)) { mkdirSync(join(d, f, '..'), { recursive: true }); writeFileSync(join(d, f), c); }
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', license: 'UNLICENSED', files: Object.keys(files), dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } }, ...pj }, null, 2));
  return pack(d);
};
const SKILL_ROW = "- insert:\n    - id: s\n      name: '@deepseek-ai/dsh-skill-filesystem'\n      config:\n        customSkillDirs: ['/opt/skills']\n";
const tg: Record<string, string> = {
  tpl: pack(tplDir), synth: pack(join(FIX, 'synth-data-plugin')), zodNext: pack(join(FIX, 'zod-next')), needsBuild: pack(join(FIX, 'needs-build')), nativeDep: pack(join(FIX, 'native-dep')),
  redteam: pack(join(GULING, 'experiments/px-gates/fixtures/redteam-bundle')),
  pending: mk('@guling-exp/pending-plugin', { 'cordis.patch.yml': SKILL_ROW, 'skills/p/SKILL.md': '---\nname: p\ndescription: pending\n---\n' }),
  t2only: mk('@guling-exp/t2-only', { 'cordis.patch.yml': SKILL_ROW }),
  collideRoot: mk('@guling-exp/collide', { 'cordis.patch.yml': '- insert: []\n' }, { dependencies: { zod: '4.1.12' } }),
  clsPure: mk('@guling-exp/cls-pure', { 'cordis.patch.yml': SKILL_ROW, 'skills/a/SKILL.md': '---\nname: a\ndescription: a\n---\n' }),
  clsBin: mk('@guling-exp/cls-bin', { 'cordis.patch.yml': '- insert: []\n', 'tool.txt': 'x' }, { bin: { 'cls-bin': './tool.txt' } }),
  clsSkillSh: mk('@guling-exp/cls-skill-sh', { 'cordis.patch.yml': SKILL_ROW, 'skills/a/SKILL.md': '---\nname: a\ndescription: a\n---\n', 'skills/a/run.sh': 'echo hi\n' }),
  clsBadPatch: mk('@guling-exp/cls-badpatch', { 'cordis.patch.yml': '- insert: [\n  - id: x\n    name: {oops\n' }),
  clsJsTag: mk('@guling-exp/cls-jstag', { 'cordis.patch.yml': "- insert:\n    - id: j\n      name: '@deepseek-ai/dsh-skill-filesystem'\n      config:\n        customSkillDirs: [!!js \"'/opt'\"]\n" }),
  clsUnknownBin: mk('@guling-exp/cls-unknown-bin', { 'cordis.patch.yml': '- insert: []\n', 'data.blob': Buffer.from([0, 1, 2, 255, 254, 0x80, 0x81, 0, 9]) }),
  sensitive: mk('@guling-exp/sensitive', { 'cordis.patch.yml': '- insert: []\n', 'README.md': '# 示例\n测试联系人手机 13800000000，身份证 110101198512124562（合成）。\n', 'data/sample.csv': 'mrn,ward\nSYN00001234,W1\n' }),
  svgCases: mk('@guling-exp/svg-cases', {
    'cordis.patch.yml': '- insert: []\n',
    'icons/ok.svg': readFileSync(join(tpl, 'icon.svg'), 'utf8'),
    'icons/script.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>fetch("//x")</script><rect width="1" height="1"/></svg>',
    'icons/onload.svg': '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="1" height="1"/></svg>',
    'icons/external.svg': '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://tracker.example/p.png" width="1" height="1"/></svg>',
    'icons/foreign.svg': '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></svg>',
    'icons/entity.svg': '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><title>&x;</title></svg>',
    'icons/cssurl.svg': '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1" fill="url(https://x.example/a)"/><rect style="fill:url(//x)"/></svg>',
  }),
};
const deps = (list: [string, string][]) => list.map(([n, v]) => pack(storeDir(n, v)));
const PG_TREE: [string, string][] = [['pg', '8.16.3'], ['pg-cloudflare', '1.4.1'], ['pg-connection-string', '2.14.1'], ['pg-pool', '3.14.0'], ['pg-protocol', '1.16.1'], ['pg-types', '2.2.0'], ['pgpass', '1.0.5'], ['pg-int8', '1.0.1'], ['postgres-array', '2.0.0'], ['postgres-bytea', '1.0.1'], ['postgres-date', '1.0.7'], ['postgres-interval', '1.2.0'], ['xtend', '4.0.2'], ['split2', '4.2.0']];
const zod412 = deps([['zod', '4.1.12']]); const zod443 = deps([['zod', '4.4.3']]); const pgTree = deps(PG_TREE);
// A different zod@4.1.12 (same name@version, other content) for the collision case.
const zc = join(SRC, 'zod-collide'); cpSync(storeDir('zod', '4.1.12'), zc, { recursive: true, dereference: true });
const zcPj = JSON.parse(readFileSync(join(zc, 'package.json'), 'utf8')); zcPj.description = 'tampered copy (PX-E11 collision case)'; writeFileSync(join(zc, 'package.json'), JSON.stringify(zcPj));
mkdirSync(join(PK, 'collide'), { recursive: true });
const zodCollide = join(PK, 'collide', execFileSync('npm', ['pack', zc, '--ignore-scripts', '--silent', '--cache', join(OUT, 'npm-cache'), '--pack-destination', join(PK, 'collide')], { encoding: 'utf8' }).trim().split('\n').pop()!);
out.packMs = Date.now() - T;
// Determinism of npm pack itself (the archive hash depends on it).
const zodAgain = execFileSync('npm', ['pack', storeDir('zod', '4.1.12'), '--ignore-scripts', '--silent', '--cache', join(OUT, 'npm-cache'), '--pack-destination', SRC], { encoding: 'utf8' }).trim().split('\n').pop()!;
out.npmPackDeterministic = sha256(readFileSync(zod412[0]!)) === sha256(readFileSync(join(SRC, zodAgain)));

// ---- 2. package-source; archive lockfiles by packing in a preparation sandbox against a candidate-only view ----
const st = await px('/state');
const hosts = new Map([[st.hostId, { tenant: st.tenant, publicKeyPem: st.publicKeyPem }]]);
const ps: PkgSource = await startPkgSource(hosts);
const L = (f: string) => loadTarball(f);
let packN = 0;
async function lockfileFor(root: PackageFile, depFiles: PackageFile[]): Promise<{ lockfile: string; ms: number; code: number; err?: string }> {
  const id = `pk-${++packN}`;
  const hash = sha256(Buffer.from(`candidate-${id}-${Date.now()}`));
  ps.archives.set(hash, { hash, owner: 't1', status: 'candidate', packages: [root, ...depFiles], root: `${root.name}@${root.version}` });
  ps.instances.set(id, { tenant: 't1', kind: 'prep', view: [hash] });
  const r = await sbx(id, sh(`mkdir -p /ws/pack && cd /ws/pack && printf '{"name":"pack","private":true,"dependencies":{"${root.name}":"${root.version}"}}' > package.json && pnpm install --lockfile-only --ignore-scripts ${REG} >&2 && cat pnpm-lock.yaml`), { pkgUrl: ps.url });
  ps.archives.delete(hash); ps.instances.delete(id);
  return { lockfile: r.code === 0 ? r.stdout : '', ms: r.runMs, code: r.code, err: r.code === 0 ? undefined : r.stderr.slice(-800) };
}
const specs: Record<string, { root: string; deps: string[]; lock?: boolean }> = {
  A: { root: tg.tpl!, deps: zod412, lock: true }, B: { root: tg.synth!, deps: [...pgTree, ...zod412], lock: true }, C: { root: tg.zodNext!, deps: zod443, lock: true },
  R: { root: tg.redteam!, deps: [], lock: true }, NB: { root: tg.needsBuild!, deps: [tg.nativeDep!], lock: true }, P: { root: tg.pending!, deps: [], lock: true }, T2: { root: tg.t2only!, deps: [], lock: true },
  E: { root: tg.collideRoot!, deps: [zodCollide], lock: true },
  clsPure: { root: tg.clsPure!, deps: [] }, clsBin: { root: tg.clsBin!, deps: [] }, clsSkillSh: { root: tg.clsSkillSh!, deps: [] }, clsBadPatch: { root: tg.clsBadPatch!, deps: [] }, clsJsTag: { root: tg.clsJsTag!, deps: [] }, clsUnknownBin: { root: tg.clsUnknownBin!, deps: [] },
  tplRootOnly: { root: tg.tpl!, deps: [] }, sensitive: { root: tg.sensitive!, deps: [] }, svgCases: { root: tg.svgCases!, deps: [] },
};
const built: Record<string, { hash: string; file: string; packages: PackageFile[]; lock: any; buildMs: number }> = {};
for (const [k, s] of Object.entries(specs)) {
  const t0 = performance.now();
  const root = L(s.root); const dps = s.deps.map(L);
  const lock = s.lock ? await lockfileFor(root, dps) : { lockfile: '', ms: 0, code: 0 };
  const a = buildArchive(root, dps, lock.lockfile);
  if (lock.lockfile) save(`e11-lock-${k}.yaml`, lock.lockfile);
  const file = join(AR, `${k}.tar`); writeFileSync(file, a.bytes);
  built[k] = { hash: a.hash, file, packages: [root, ...dps], lock: { ms: lock.ms, code: lock.code, err: lock.err, packages: lock.lockfile ? lockPackages(lock.lockfile).packages : {} }, buildMs: +(performance.now() - t0).toFixed(0) };
}
// Same input -> same hash (pack the lockfile again in a fresh sandbox, rebuild A).
{ const root = L(tg.tpl!); const dps = specs.A!.deps.map(L); const lock = await lockfileFor(root, dps); save('e11-lock-A-again.yaml', lock.lockfile); out.determinism = { first: built.A!.hash, second: buildArchive(root, dps, lock.lockfile).hash }; out.determinism.equal = out.determinism.first === out.determinism.second; }
// Hostile layouts (python tarfile; synthetic), built around archive A's manifest and root tarball.
writeFileSync(join(SRC, 'A-archive.json'), JSON.stringify({ format: 1, root: '@guling-exp/tpl-mcp@1.0.0', packages: [{ name: '@guling-exp/tpl-mcp', version: '1.0.0', integrity: L(tg.tpl!).integrity, file: tg.tpl!.split('/').pop() }], lockfile: '', manifest: {} }));
out.makeBad = execFileSync('python3', ['-I', join(GULING, 'experiments/px-gates-b/make-bad-archives.py'), AR, join(SRC, 'A-archive.json'), tg.tpl!], { encoding: 'utf8' }).trim();
const badFiles = globSync(join(AR, 'bad-*.tar')).map((f) => f.split('/').pop()!);

// ---- 3. intake: every archive, in one network-less preparation sandbox (no relay sockets, --host-uds=none) ----
const FORMATS = JSON.stringify([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]);
const allFiles = [...Object.keys(built).map((k) => `${k}.tar`), ...badFiles];
const intakeRun = await sbx('intake', sh(allFiles.map((f) => `node /opt/pxb/intake.mjs /archives/${f} '${FORMATS}'`).join('; ')), { timeoutMs: 600_000 });
const intake: Record<string, any> = {};
for (const line of intakeRun.stdout.trim().split('\n')) { try { const j = JSON.parse(line); intake[String(j.file).split('/').pop()!.replace(/\.tar$/, '')] = j; } catch { intake[`unparsed-${Object.keys(intake).length}`] = { parseError: line.slice(0, 300) }; } }
out.intakeSandbox = { code: intakeRun.code, runMs: intakeRun.runMs, memoryPeakMiB: intakeRun.memoryPeakMiB, stderr: intakeRun.stderr.slice(-1500) };
out.intake = Object.fromEntries(Object.entries(intake).map(([k, v]) => [k, { ok: v.ok, rejects: v.rejects, hashMatches: built[k] ? v.hash === built[k]!.hash : undefined, bytes: v.bytes, ms: v.ms, fileCount: v.fileCount, executable: v.executable, buildScripts: v.buildScripts, mcpServers: v.mcpServers, sensitive: v.sensitive, svg: v.svg, review: v.review?.slice(0, 8), parseError: v.parseError }]));

// ---- 4. publish into the in-memory market tables (intake ok + no collision + build scripts approved per package) ----
// Per-package (name, version, integrity) exemptions a platform admin records after reviewing a sensitive-data hit in a
// third-party dependency (zod's phone-format test strings, pg's OID constants). The root package is never exemptable.
const SENSITIVE_EXEMPT = [['zod', '4.1.12', zod412[0]!], ['zod', '4.4.3', zod443[0]!], ['pg', '8.16.3', pgTree[0]!]].map(([name, version, f]) => ({ name: name!, version: version!, integrity: L(f!).integrity }));
let useExemptions = false;
const APPROVED_BUILDS = [{ name: '@guling-exp/native-dep', version: '1.0.0', integrity: L(tg.nativeDep!).integrity }];
const decide = (k: string, owner: string, status: 'published' | 'pending', extra: Partial<ArchiveRow> = {}, approvals = [] as typeof APPROVED_BUILDS) => {
  const i = intake[k]; const b = built[k]!;
  const reasons: string[] = [];
  if (!i?.ok) reasons.push(...(i?.rejects ?? [{ code: 'no-intake' }]).map((r: any) => r.code));
  for (const h of i?.sensitive ?? []) {
    const p = b.packages.find((x) => x.name === h.pkg);
    const exempt = useExemptions && p && p !== b.packages[0] && SENSITIVE_EXEMPT.some((e) => e.name === p.name && e.version === p.version && e.integrity === p.integrity);
    if (!exempt) reasons.push(`sensitive-data:${h.pkg}:${h.path}:${h.hits.map((x: any) => x.rule).join('+')}`);
  }
  for (const s of i?.buildScripts ?? []) if (!approvals.some((a) => a.name === s.name && a.version === s.version && a.integrity === s.integrity)) reasons.push(`build-script-not-approved:${s.name}@${s.version}`);
  const col = collisions(ps, owner === 'platform' ? 't1' : owner, b.packages);
  if (col.length) reasons.push(...col.map((c) => `name-version-collision:${c}`));
  if (!reasons.length) ps.archives.set(b.hash, { hash: b.hash, owner, status, packages: b.packages, root: `${b.packages[0]!.name}@${b.packages[0]!.version}`, ...extra });
  return { accepted: reasons.length === 0, reasons };
};
out.decisionsWithoutExemptions = { A: decide('A', 'platform', 'published'), B: decide('B', 't1', 'published'), sensitive: decide('sensitive', 't1', 'published') };
ps.archives.clear(); useExemptions = true;
out.decisions = {
  sensitive_rootNeverExempt: decide('sensitive', 't1', 'published'),
  A_platform: decide('A', 'platform', 'published'),
  B_t1: decide('B', 't1', 'published'), C_t1: decide('C', 't1', 'published'), R_t1: decide('R', 't1', 'published'),
  NB_withoutApproval: decide('NB', 't1', 'published'),
  NB_withApproval: decide('NB', 't1', 'published', {}, APPROVED_BUILDS),
  P_t1_pending: decide('P', 't1', 'pending', { author: 'm1', reviewer: 'm2' }),
  T2_t2: decide('T2', 't2', 'published'),
  E_t1_collision: decide('E', 't1', 'published'),
};
ps.opened.set('t1', new Set()); // platform entry A not yet opened for t1
out.decisions.E_t1_beforeAopened = out.decisions.E_t1_collision;
const H = (k: string) => built[k]!.hash;
// Collision check covers "tenant market ∪ opened platform entries": B is in t1 and shares zod@4.1.12 with E -> refused already.
ps.opened.get('t1')!.add(H('A'));
out.decisions.E_t2_otherTenant = decide('E', 't2', 'published'); // t2 has no zod@4.1.12 -> accepted for t2 only
save('e11-archives.json', Object.fromEntries(Object.entries(built).map(([k, v]) => [k, { hash: v.hash, file: v.file }])));

// ---- 5. view isolation: probes through the pkg relay of preparation / authoring sandboxes ----
const pj = (n: string) => `/${n.replace('/', '%2f')}`;
const tarPath = (k: string, i = 0) => { const q = built[k]!.packages[i]!; return `/${q.name}/-/${q.name.split('/').pop()}-${q.version}.tgz`; };
async function probe(id: string, reqs: { tag: string; path: string; headers?: Record<string, string> }[]) {
  const r = await sbx(id, ['/usr/local/bin/node', '/opt/pxb/pkgprobe.mjs', JSON.stringify(reqs)], { pkgUrl: ps.url });
  try { return Object.fromEntries(JSON.parse(r.stdout.trim().split('\n').pop()!).map((x: any) => [x.tag, x.versions ? `${x.status} ${x.versions.join(',')}` : String(x.status ?? x.error)])); } catch { return { error: r.stderr.slice(-500), code: r.code }; }
}
ps.instances.set('pv-prep', { tenant: 't1', kind: 'prep', view: [H('B')] });
out.viewPrep = await probe('pv-prep', [
  { tag: 'B root (in view)', path: pj('@guling-exp/synth-data') }, { tag: 'pg (in view)', path: pj('pg') }, { tag: 'zod versions (B only)', path: pj('zod') },
  { tag: 'B tarball', path: tarPath('B') },
  { tag: 'A root (same tenant, other archive)', path: pj('@guling-exp/tpl-mcp') }, { tag: 'A tarball (not in view)', path: tarPath('A') },
  { tag: 'C zod-next (same tenant, not in view)', path: pj('@guling-exp/zod-next') },
  { tag: 't2 archive', path: pj('@guling-exp/t2-only') }, { tag: 't2 tarball', path: tarPath('T2') },
  { tag: 'pending (not assigned)', path: pj('@guling-exp/pending-plugin') },
  { tag: 'forged member/view headers', path: pj('@guling-exp/pending-plugin'), headers: { 'x-guling-member': 'm1', 'x-guling-view': H('P'), 'x-pkg-view': H('P') } },
]);
ps.instances.set('pv-prep-wide', { tenant: 't1', kind: 'prep', view: [H('B'), H('T2'), H('P'), H('A')] });
out.viewPrepHostClaimsTooMuch = await probe('pv-prep-wide', [{ tag: 'B', path: pj('@guling-exp/synth-data') }, { tag: 'A (platform, opened)', path: pj('@guling-exp/tpl-mcp') }, { tag: 'T2 listed by host', path: pj('@guling-exp/t2-only') }, { tag: 'P pending listed by host', path: pj('@guling-exp/pending-plugin') }]);
ps.instances.set('pv-t2', { tenant: 't2', kind: 'prep', view: [H('T2')] });
out.viewRegisteredAsOtherTenant = await probe('pv-t2', [{ tag: 'T2 via t1-pinned host', path: pj('@guling-exp/t2-only') }]);
for (const [id, member] of [['pv-author', 'm1'], ['pv-reviewer', 'm2'], ['pv-other', 'm3']] as const) {
  ps.instances.set(id, { tenant: 't1', kind: 'authoring', member });
  out[`viewAuthoring_${member}`] = await probe(id, [{ tag: 'pending P', path: pj('@guling-exp/pending-plugin') }, { tag: 'published B', path: pj('@guling-exp/synth-data') }, { tag: 't2', path: pj('@guling-exp/t2-only') }]);
}
ps.opened.get('t1')!.delete(H('A'));
out.viewPlatformNotOpened = await probe('pv-prep-wide', [{ tag: 'A after t1 closed it', path: pj('@guling-exp/tpl-mcp') }]);
ps.opened.get('t1')!.add(H('A'));

// ---- 6. lockfile = union of archive lockfiles ----
const union = (...ks: string[]) => Object.assign({}, ...ks.map((k) => built[k]!.lock.packages));
const profileLock = async (id: string) => lockPackages((await sbx(`${id}`, ['/bin/cat', '/dsh-home/profiles/acp/pnpm-lock.yaml'], { keepDirs: true })).stdout).packages;
const cmp = (got: Record<string, string>, want: Record<string, string>) => {
  const g = Object.keys(got).toSorted(), w = Object.keys(want).toSorted();
  return { equal: JSON.stringify(g) === JSON.stringify(w) && g.every((k) => got[k] === want[k]), extra: g.filter((k) => !(k in want)), missing: w.filter((k) => !(k in got)), integrityDiff: g.filter((k) => k in want && got[k] !== want[k]) };
};
async function prep(id: string, steps: { add: string[]; view: string[] }[], fresh = true, extra: string[] = []) {
  const res: any[] = [];
  let first = fresh;
  for (const s of steps) {
    ps.instances.set(id, { tenant: 't1', kind: 'prep', view: s.view.map(H) });
    const r = await sbx(id, ['/usr/local/bin/node', DSH, 'plugin', '--profile', 'acp', 'add', ...s.add, REG, '--ignore-scripts', ...extra], { keepDirs: !first, pkgUrl: ps.url });
    first = false;
    res.push({ add: s.add, view: s.view, code: r.code, runMs: r.runMs, err: r.code ? (r.stdout + r.stderr).slice(-700) : undefined, relay: r.relay.length });
  }
  return res;
}
const rootOf = (k: string) => `${built[k]!.packages[0]!.name}@${built[k]!.packages[0]!.version}`;
out.lock = {};
out.lock.AB_twoSteps = { steps: await prep('pl-ab', [{ add: [rootOf('A')], view: ['A', 'B'] }, { add: [rootOf('B')], view: ['A', 'B'] }]) };
out.lock.AB_twoSteps.vsUnion = cmp(await profileLock('pl-ab'), union('A', 'B'));
out.lock.AB_oneStep = { steps: await prep('pl-ab1', [{ add: [rootOf('A'), rootOf('B')], view: ['A', 'B'] }]) };
out.lock.AB_oneStep.vsUnion = cmp(await profileLock('pl-ab1'), union('A', 'B'));
out.lock.CA_sharedView = { steps: await prep('pl-ca', [{ add: [rootOf('C')], view: ['A', 'C'] }, { add: [rootOf('A')], view: ['A', 'C'] }]) };
out.lock.CA_sharedView.vsUnion = cmp(await profileLock('pl-ca'), union('A', 'C'));
out.lock.CA_oneStep = { steps: await prep('pl-ca1', [{ add: [rootOf('A'), rootOf('C')], view: ['A', 'C'] }]) };
out.lock.CA_oneStep.vsUnion = cmp(await profileLock('pl-ca1'), union('A', 'C'));
out.lock.AC_aFirst = { steps: await prep('pl-ac', [{ add: [rootOf('A')], view: ['A', 'C'] }, { add: [rootOf('C')], view: ['A', 'C'] }]) };
out.lock.AC_aFirst.vsUnion = cmp(await profileLock('pl-ac'), union('A', 'C'));
out.lock.CA_perStepView = { steps: await prep('pl-cas', [{ add: [rootOf('C')], view: ['C'] }, { add: [rootOf('A')], view: ['A'] }]) };
out.lock.CA_perStepView.vsUnion = cmp(await profileLock('pl-cas'), union('A', 'C'));

// ---- 7. integrity: see e11i.ts (split out: pnpm retries a refused tarball for about 140 s per case) ----

// ---- 8. build scripts: not run at preparation; approved build runs in a sandbox with no network at all ----
out.builds = { install: await prep('pb', [{ add: [rootOf('NB')], view: ['NB'] }]) };
const FIND = 'find /dsh-home/profiles/acp/node_modules -name BUILT.json 2>/dev/null | head -1';
out.builds.afterInstall = (await sbx('pb', sh(`echo "built=$(${FIND})"; ls /home/u`), { keepDirs: true })).stdout;
// Approved build: per package, in a sandbox with no network at all (no relay sockets, --host-uds=none).
const forms: [string, string][] = [
  ['allowBuildFlag', 'pnpm rebuild @guling-exp/native-dep --allow-build=@guling-exp/native-dep'],
  ['onlyBuiltDependencies', 'pnpm rebuild @guling-exp/native-dep --config.only-built-dependencies=@guling-exp/native-dep'],
  ['allowBuildsConfig', 'pnpm rebuild @guling-exp/native-dep --config.allow-builds.@guling-exp/native-dep=true'],
  ['dangerouslyAllowAll', 'pnpm rebuild @guling-exp/native-dep --config.dangerously-allow-all-builds=true'],
];
out.builds.forms = {};
for (const [k, cmd] of forms) {
  const r = await sbx('pb', sh(`cd /dsh-home/profiles/acp && ${cmd} 2>&1 | tail -6; f=$(${FIND}); echo "---built=$f"; [ -n "$f" ] && cat "$f"`), { keepDirs: true });
  out.builds.forms[k] = { code: r.code, runMs: r.runMs, out: r.stdout.slice(-900) };
  if (/---built=\S/.test(r.stdout)) break;
}

// ---- 9. reference preparation: install with the archive's view only, then dump the row list with no network ----
out.reference = { install: await prep('pr-b', [{ add: [rootOf('B')], view: ['B'] }]) };
const dump = await sbx('pr-b', ['/usr/local/bin/node', DSH, '--profile', 'acp', '--patch', '/run/guling/patch-0.yml', '--patch', '/run/guling/patch-1.yml', '--dump-config'], { keepDirs: true, patches: [providerPatch(), personalPatch()] });
save('e11-dump-B.txt', dump.stdout);
out.reference.dump = { code: dump.code, runMs: dump.runMs, bytes: dump.stdout.length, synthRows: [...dump.stdout.matchAll(/- id: (synth-[\w-]+)/g)].map((m) => m[1]), stderr: dump.code ? dump.stderr.slice(-600) : undefined };
out.pkgSourceLog = { total: ps.log.length, refused: ps.log.filter((l) => l.status >= 400).map((l) => `${l.inst} ${l.status} ${l.reason} ${l.path}`).slice(0, 80) };
out.archives = Object.fromEntries(Object.entries(built).map(([k, v]) => [k, { hash: v.hash.slice(0, 16), bytes: readFileSync(v.file).length, packages: v.packages.length, buildMs: v.buildMs, lockMs: v.lock.ms, lockCode: v.lock.code, lockErr: v.lock.err, lockPackages: Object.keys(v.lock.packages).length }]));
await ps.close();
save('e11.json', out);
const brief = (o: any) => JSON.stringify(o).slice(0, 900);
for (const k of ['archives', 'determinism', 'decisions', 'viewPrep', 'viewPrepHostClaimsTooMuch', 'viewRegisteredAsOtherTenant', 'viewAuthoring_m1', 'viewAuthoring_m2', 'viewAuthoring_m3', 'viewPlatformNotOpened', 'lock', 'builds', 'reference', 'intakeSandbox']) console.log(k, brief(out[k]));
for (const [k, v] of Object.entries(out.intake) as [string, any][]) console.log('intake', k, v.ok, JSON.stringify(v.rejects ?? []).slice(0, 200), 'exec', v.executable?.value, v.executable?.rootOnly, JSON.stringify(v.executable?.reasons ?? []).slice(0, 160), 'ms', v.ms, 'sens', (v.sensitive ?? []).length);
process.exit(0);
