// `pnpm runtime-personal:image:check` (spec 039 T009, AC2 / AC3): builds the personal host image (`redteam` target,
// which is `personal` plus the probes), runs one host container in the compose form (6 capabilities, the generated
// seccomp profile, no-new-privileges, read-only root, private cgroup namespace, tmpfs) on real runsc, and checks:
//   NFR-SEC-008 宿主进程以非 root uid 运行且没有任何能力
//   NFR-SEC-008 宿主进程不能读写 runsc 状态、cgroup 与实例数据
//   REQ-SES-010 磁盘配额对 DSH_HOME、HOME 与工作区合计生效
//   NFR-SEC-008 沙箱根无 setuid 文件且不含宿主代码与密钥
//   REQ-SES-002 停止后无 runsc 状态与 cgroup 残留
//   NFR-SEC-008 宿主进程退出时启动器停止全部沙箱、卸载并以非零码退出 (exit code 70)
// Spec 041 T007 adds the intake host (same image, HOST_CLASS=intake): scan / vuln / reference / read-file sandboxes on real
// runsc, the intake canary, job directory deletion (vulnerability database: INTAKE_CHECK_VULNDB, a Trivy cache dir).
// Spec 041 (kernel review H1, AC13): an approved build on real runsc — a generation prepared through the relay from a
// stand-in package source (mTLS, the build-closure fixture's two scripted packages, `--ignore-scripts`), then the build
// sandbox runs the image's pnpm `rebuild` for one listed package only: only its marker appears, a forged argv naming the
// other package is refused (launch-invalid), and the build script reaches no network.
// Spec 043 T007: the non-production personal host (HOST_CLASS=personal-nonprod, same image): an authoring instance with
// the author-view relay, the packing sandbox on real runsc (its OCI spec captured while it runs: the workspace only,
// ro,nosuid,nodev,noexec; only the pkg socket; no credential), deterministic packing, refused links and forbidden files,
// a missing dependency listed by name, `index-plugins`, refused builds, the kernel's plugin CLI failing against the
// read-only profile (profile bytes unchanged) and a draft trial (prepare through the preparation view, `--dump-config`
// rows attributed to the draft, start).
// Spec 047: `--version <v>` checks any version of the support matrix (default: the production version); the Creator skill
// directory is compared with the image's own CREATOR_SKILLS declaration, and an image without a packing shape (a version
// without the authoring composition) is checked for the launcher's actual behaviour instead (kernel review M1).
// Usage: node apps/runtime-host/image/check.ts [--version <v>] [--no-build] [--keep]. Only `guling-p039-imgcheck*` resources are
// created and removed. Docker Hub may be unreachable: the build uses a copy of the Dockerfile without the `# syntax`
// directive (frontend selection only) in .tmp/.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createServer as createHttpsServer } from 'node:https';
import { makePki } from '../test/relay-fixture.ts';
import { packageJsonOf, readArchive, viewPackument, viewTarball, type ViewPackage } from '../../../packages/core/src/index.ts';
import { buildAll } from '../../../tools/plugin-fixtures/src/build.ts';

const ROOT = join(import.meta.dirname, '../../..');
const MATRIX = JSON.parse(readFileSync(join(ROOT, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string; versions: { version: string; image: string }[] };
const versionFlag = process.argv.indexOf('--version');
const VERSION = versionFlag < 0 ? MATRIX.production : (process.argv[versionFlag + 1] ?? '');
const MATRIX_ENTRY = MATRIX.versions.find((v) => v.version === VERSION);
if (MATRIX_ENTRY === undefined) {
  console.error(`--version 只接受支持矩阵中的版本：${MATRIX.versions.map((v) => v.version).join(', ')}`);
  process.exit(2);
}
const IMAGE = `guling-dsh-runtime-personal:${VERSION}-check`;
const NAME = 'guling-p039-imgcheck';
const TMP = join(ROOT, '.tmp/p039/imgcheck');
const SECRET = `synthetic-${Date.now()}-host-secret-0123456789`;
const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const M = '44444444-4444-4444-8444-444444444444';
/** The image's own kernel entry allowlist (kernel review 4: nothing kernel-specific is written here). */
const imageAllowedEntries = () => docker(['image', 'inspect', IMAGE, '--format', '{{range .Config.Env}}{{println .}}{{end}}']).split('\n').find((l) => l.startsWith('ALLOWED_ENTRIES='))?.slice('ALLOWED_ENTRIES='.length) ?? '';
const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const results: { name: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  results.push({ name, ok, ...(ok ? {} : { detail: JSON.stringify(detail).slice(0, 600) }) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` ${JSON.stringify(detail).slice(0, 600)}`}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function build(): void {
  const src = readFileSync(join(ROOT, MATRIX_ENTRY!.image, 'Dockerfile'), 'utf8');
  mkdirSync(TMP, { recursive: true });
  const copy = join(TMP, 'Dockerfile');
  writeFileSync(copy, src.replace(/^# syntax=.*\n/, ''));
  // Spec 041: a verified local Trivy release directory may replace the download (TRIVY_DIST_DIR; SHA-256 checked either way).
  const dist = process.env.TRIVY_DIST_DIR;
  execFileSync('docker', ['build', '-f', copy, '--target', 'redteam', '--build-arg', 'GVISOR_IMAGE=guling-plugin-runner:dev', ...(dist ? ['--build-context', `trivy-dist=${dist}`] : []), '-t', IMAGE, ROOT], { stdio: 'inherit' });
}

function secrets(): string {
  const dir = join(TMP, 'secrets');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const pki = makePki(dir, 'check-ca');
  const client = pki.issue('host', 'runtime-dsh-pc', 'clientAuth');
  writeFileSync(join(dir, 'runtime_host_secret'), SECRET);
  writeFileSync(join(dir, 'relay_ca'), pki.ca);
  writeFileSync(join(dir, 'relay_cert'), client.cert);
  writeFileSync(join(dir, 'relay_key'), client.key);
  for (const f of ['runtime_host_secret', 'relay_ca', 'relay_cert', 'relay_key']) chmodSync(join(dir, f), 0o400);
  return dir;
}

function run(dir: string): string {
  spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
  docker([
    'run', '-d', '--name', NAME, '--user', '0:0', '--init', '--read-only', '--cgroupns=private', '--cap-drop=ALL',
    ...['SYS_ADMIN', 'SETUID', 'SETGID', 'SYS_CHROOT', 'CHOWN', 'DAC_OVERRIDE'].flatMap((c) => ['--cap-add', c]),
    '--security-opt', 'no-new-privileges:true', '--security-opt', `seccomp=${join(ROOT, 'deploy/compose/seccomp/runtime-personal.json')}`,
    '--tmpfs', '/var/lib/guling/p:size=2560m,mode=0711', '--tmpfs', '/run/rh:size=16m,mode=0711', '--tmpfs', '/tmp:size=64m,noexec',
    '--memory', '5632m', '--memory-swap', '5632m', '--pids-limit', '4096', '--cpus', '4', '-p', '127.0.0.1::7070',
    '-e', 'HOST_ID=runtime-dsh-pc', '-e', 'MAX_INSTANCES=4', '-e', 'HOST_DATA_BUDGET_MIB=2048', '-e', 'DEV_QUOTA_CAP_MIB=512', '-e', 'PERSONAL_FORM=dev',
    '-e', 'ALLOWED_INSTANCE_SECRETS=GULING_MODEL_KEY', '-e', `ALLOWED_ENTRIES=${[imageAllowedEntries(), '/opt/guling-redteam/probe.mjs', '/opt/guling-redteam/fill.mjs'].filter(Boolean).join(',')}`,
    '-e', 'RELAY_UPSTREAM_MODEL=https://model-gateway.kernel-p1:8093', '-e', 'RELAY_UPSTREAM_DP=https://data-plane.kernel-p1:8094', '-e', 'RELAY_UPSTREAM_PKG=https://package-source.kernel-p1:8095',
    ...['runtime_host_secret', 'relay_ca', 'relay_cert', 'relay_key'].flatMap((f) => ['-v', `${join(dir, f)}:/run/secrets/${f}:ro`]),
    IMAGE,
  ]);
  return `http://${docker(['port', NAME, '7070/tcp']).split('\n')[0]!.replace('0.0.0.0', '127.0.0.1')}`;
}

const auth = { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' };
const launch = (id: string, script: string, args: string[], quotaMiB = 512) => ({
  instanceId: id, instanceClass: 'personal', kernelVersion: VERSION, tenantId: T, spaceId: S, memberId: M, purpose: id.endsWith('1') ? 'clinical' : 'research', quotaMiB,
  limits: { memoryMiB: 768, pids: 512, cpus: 2 }, exec: { entry: 'node', args: [script, ...args], env: { HOME: '${INSTANCE_ROOT}/home' } },
  dirs: ['home', 'dsh-home', 'agents-home'], stateDirs: ['dsh-home'], launchDir: 'launch',
  instanceSecrets: { GULING_MODEL_KEY: 'glm_synthetic-check-key' }, files: [{ path: `${T}/.guling-root`, content: '' }], profileFiles: [],
});

/** Starts an instance and returns the first JSON line it prints on stdout (over the stdio WebSocket). */
async function startAndRead(base: string, body: ReturnType<typeof launch>): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}/instances`, { method: 'POST', headers: auth, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  if (res.status !== 201) throw new Error(`launch ${body.instanceId}: HTTP ${res.status} ${await res.text()}`);
  const { attachToken } = (await res.json()) as { attachToken: string };
  const ws = new WebSocket(`${base.replace('http', 'ws')}/instances/${body.instanceId}/stdio`, { headers: { authorization: `Bearer ${SECRET}`, 'x-attach-token': attachToken } });
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no output from ${body.instanceId}`)), 120_000);
    ws.on('message', (d: Buffer) => {
      buf += d.toString();
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      ws.close();
      resolve(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      if (buf.indexOf('\n') < 0) reject(new Error(`stdio closed ${code} ${reason.toString()}`));
    });
    ws.on('error', reject);
  });
}

const statusOf = (pid: string) => Object.fromEntries(docker(['exec', NAME, 'cat', `/proc/${pid}/status`]).split('\n').map((l) => l.split(':\t')).filter((x) => x.length === 2).map(([k, v]) => [k!, v!.trim()]));

async function main(): Promise<void> {
  if (!process.argv.includes('--no-build')) build();
  const base = run(secretsDir);
  let health: Record<string, unknown> = {};
  for (let i = 0; i < 120; i++) {
    health = (await fetch(`${base}/healthz`).then((r) => r.json()).catch(() => ({}))) as Record<string, unknown>;
    if (health.ok === true) break;
    await sleep(500);
  }
  if (health.sandbox !== 'available') {
    console.log(docker(['logs', '--tail', '40', NAME]));
    throw new Error(`sandbox not available: ${JSON.stringify(health)}`);
  }
  if ((await fetch(`${base}/host/pin`, { method: 'POST', headers: auth, body: JSON.stringify({ tenantId: T }) })).status !== 200) throw new Error('pin failed');

  // Host process: uid 10010, effective / permitted / inheritable / ambient capability sets empty, bounding ≤ the 6.
  const hostPid = docker(['exec', NAME, 'sh', '-c', "for p in /proc/[0-9]*; do grep -qs '^Uid:\\s*10010' $p/status && grep -qs 'runtime-host/src/main.ts' $p/cmdline && basename $p; done | head -n1"]);
  const st = statusOf(hostPid);
  check('NFR-SEC-008 宿主进程以非 root uid 运行且没有任何能力', hostPid !== '' && st.Uid?.split(/\s+/).every((u) => u === '10010') === true && ['CapEff', 'CapPrm', 'CapInh', 'CapAmb'].every((k) => /^0+$/.test(st[k] ?? '')) && (BigInt(`0x${st.CapBnd ?? '0'}`) & ~0x2400c3n) === 0n && st.NoNewPrivs === '1' && st.Seccomp === '2', st);

  // Quota: DSH_HOME + HOME + workspace share one tmpfs (dev form caps 2048 → 512 MiB; asked 256).
  const fill = (await startAndRead(base, launch('pi-check-1', '/opt/guling-redteam/fill.mjs', [`/data/ws/${T}/${S}/${M}/clinical`], 256))).fill as { totalMiB: number; error: string; written: Record<string, number> };
  check('REQ-SES-010 磁盘配额对 DSH_HOME、HOME 与工作区合计生效', fill.error === 'ENOSPC' && fill.totalMiB <= 256 && fill.totalMiB >= 192 && Object.values(fill.written).every((n) => n > 0), fill);

  // uid 10010 (no capabilities) cannot read or write runsc state, cgroups, instance data or the secrets.
  const probe = docker(['exec', '-u', '10010:10010', NAME, 'node', '-e', `
    const fs=require('fs');const t=(f)=>{try{f();return 'ALLOWED'}catch(e){return e.code}};
    console.log(JSON.stringify({
      runscState:t(()=>fs.readdirSync('/run/rh/runsc')),
      cgroupWrite:t(()=>fs.writeFileSync('/sys/fs/cgroup/guling-personal/pi-check-1/memory.max','max')),
      cgroupProcs:t(()=>fs.writeFileSync('/sys/fs/cgroup/guling-personal/cgroup.procs','1')),
      data:t(()=>fs.readdirSync('/var/lib/guling/p/pi-check-1/data')),
      dataHome:t(()=>fs.readdirSync('/var/lib/guling/p/pi-check-1/data/home')),
      instr:t(()=>fs.writeFileSync('/var/lib/guling/p/pi-check-1/instr/x','x')),
      secret:t(()=>fs.readFileSync('/run/secrets/runtime_host_secret')),
      key:t(()=>fs.readFileSync('/run/secrets/relay_key')),
      bundle:t(()=>fs.readdirSync('/run/rh/runsc/bundles'))}))`]);
  const access = JSON.parse(probe) as Record<string, string>;
  check('NFR-SEC-008 宿主进程不能读写 runsc 状态、cgroup 与实例数据', Object.values(access).every((v) => v !== 'ALLOWED'), access);

  const setuid = docker(['exec', NAME, 'sh', '-c', 'find /opt/sbxroot -xdev -perm /6000 -type f; for p in /opt/sbxroot/app /opt/sbxroot/usr/local/bin/runsc /opt/sbxroot/usr/local/bin/gvisor-bin /opt/sbxroot/var/lib/guling /opt/sbxroot/run/secrets; do test -e $p && echo $p; done; find /opt/sbxroot -xdev \\( -name "*.key" -o -name "runtime_host_secret" \\) -print; true']);
  check('NFR-SEC-008 沙箱根无 setuid 文件且不含宿主代码与密钥', setuid === '', setuid);

  // The probe battery as a smoke run (the red-team assertions live in e2e/personal/redteam.isolation.test.ts).
  const red = (await startAndRead(base, launch('pi-check-2', '/opt/guling-redteam/probe.mjs', [JSON.stringify({ workspace: `/data/ws/${T}/${S}/${M}/research`, tenant: T })]))).probe as Record<string, Record<string, Record<string, unknown>>>;
  check('NFR-SEC-008 沙箱内读不到宿主密钥且只有回环转发', red.secrets!['/run/secrets']!.readable === false && red.secrets!['/run/rh']!.readable === false && red.net!['127.0.0.1:18080']!.connected === true, red.secrets);

  // Spec 040 T011: the empty plugin set's base profile is produced in the prepare sandbox (no network besides the pkg
  // relay, which the bootstrap does not use), then checked in the verify sandbox (no network, no model credential,
  // the generation mounted entry by entry read-only); a start into the prepared generation succeeds.
  const shape = JSON.parse(docker(['image', 'inspect', IMAGE, '--format', '{{range .Config.Env}}{{println .}}{{end}}']).split('\n').find((l) => l.startsWith('PREP_SHAPE='))!.slice('PREP_SHAPE='.length)) as { profileDir: string; entries: { name: string; kind: string }[]; homePatch: string; bootstrap: string[]; verify: string[] };
  const DSH = imageAllowedEntries().split(',').find((e) => e.includes('@deepseek-ai/dsh'))!;
  const penv = { HOME: '${INSTANCE_ROOT}/home', DSH_HOME: '${INSTANCE_ROOT}/dsh-home', DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home', DSH_TELEMETRY_DISABLED: '1', NARB_DISABLE_NATIVE_CACHE: '1', npm_config_update_notifier: 'false' };
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
  const prepRes = await post('/instances/pi-check-3/prepare', { generation: 1, allocation: { spaceId: S, memberId: M, purpose: 'research', quotaMiB: 256 }, runs: [{ entry: DSH, args: shape.bootstrap }], env: penv, pnpmRc: { fetchRetries: 0 }, view: [] });
  const prepared = (await prepRes.json()) as { present?: string[]; ms?: number };
  check('REQ-KER-011 空插件集的基础 profile 在准备沙箱中产生（bootstrap）', prepRes.status === 200 && prepared.present?.includes('package.json') === true, prepared);
  const profile = { generation: 1, profileDir: shape.profileDir, entries: shape.entries, present: prepared.present ?? [], homePatch: shape.homePatch };
  const verRes = await post('/instances/pi-check-3/verify', { generation: 1, exec: { entry: DSH, args: shape.verify.filter((a) => a !== '{patches}') }, profileFiles: [], profile });
  const verified = (await verRes.json()) as { code?: number; stdout?: string };
  check('REQ-KER-011 核对沙箱中 --dump-config 读出逐项只读挂载的 profile 的行清单', verRes.status === 200 && verified.code === 0 && /^# == /m.test(verified.stdout ?? ''), { status: verRes.status, code: verified.code, head: (verified.stdout ?? '').slice(0, 200) });
  // The instance writes to its profile entries and the home patch: EROFS (entries mounted read-only one by one); the
  // kernel home itself stays writable (positive control).
  const pd = `/inst/dsh-home/${shape.profileDir}`;
  const writes = [`${pd}/package.json`, `${pd}/node_modules/x.js`, `/inst/dsh-home/${shape.homePatch}`, '/inst/dsh-home/control.txt'];
  const body = { ...launch('pi-check-3', '/opt/guling-redteam/probe.mjs', [JSON.stringify({ workspace: `/data/ws/${T}/${S}/${M}/research`, tenant: T }), JSON.stringify({ tryWrites: writes })], 256), profile };
  const started = (await startAndRead(base, body as never).catch((e: unknown) => ({ error: String(e) }))) as { probe?: { tryWrites?: Record<string, { written: boolean; code?: string }> }; error?: string };
  const w = started.probe?.tryWrites ?? {};
  check('REQ-KER-011 以准备好的代启动实例（profile 条目逐项只读挂载）', started.probe !== undefined, started.error ?? 'ok');
  // A present entry is a read-only bind mount (EROFS); a missing entry's read-only empty placeholder and the read-only
  // home patch (mode 0444) refuse earlier with EACCES — either way nothing is written.
  check('NFR-SEC-008 实例中写 profile 条目与 home patch 被拒（EROFS / EACCES），DSH_HOME 本身可写', w[`${pd}/package.json`]?.code === 'EROFS' && writes.slice(0, 3).every((p) => w[p]?.written === false && ['EROFS', 'EACCES'].includes(w[p]?.code ?? '')) && w['/inst/dsh-home/control.txt']?.written === true, w);
  const stale = await post('/instances/pi-check-3/prepare', { generation: 1, allocation: { spaceId: S, memberId: M, purpose: 'research', quotaMiB: 256 }, runs: [{ entry: DSH, args: shape.bootstrap }], env: penv, pnpmRc: {}, view: [] });
  check('REQ-KER-011 运行中的实例不能准备新代', stale.status === 409, { status: stale.status });

  for (const id of ['pi-check-1', 'pi-check-2', 'pi-check-3']) await fetch(`${base}/instances/${id}`, { method: 'DELETE', headers: auth });
  await sleep(1000);
  const residue = docker(['exec', NAME, 'sh', '-c', 'runsc --root=/run/rh/runsc list -quiet; ls /sys/fs/cgroup/guling-personal | grep -v "^cgroup\\.\\|^cpu\\|^memory\\|^pids\\|^io\\|^hugetlb\\|^rdma\\|^misc" ; ls /var/lib/guling/p; ls /run/rh/runsc/bundles; grep " /var/lib/guling/p/" /proc/mounts; true']);
  const h2 = (await (await fetch(`${base}/healthz`)).json()) as { draining: boolean; dataBudget: { usedMiB: number } };
  check('REQ-SES-002 停止后无 runsc 状态与 cgroup 残留', residue === '' && h2.draining === false && h2.dataBudget.usedMiB === 0, { residue, h2 });

  // Host process exit: the launcher stops every sandbox, unmounts and exits 70.
  await startAndRead(base, launch('pi-check-1', '/opt/guling-redteam/probe.mjs', [JSON.stringify({ workspace: `/data/ws/${T}/${S}/${M}/clinical`, tenant: T })])).catch(() => undefined);
  spawnSync('docker', ['exec', '-u', '10010:10010', NAME, 'sh', '-c', `kill -KILL ${hostPid}`], { stdio: 'ignore' });
  const code = docker(['wait', NAME]);
  check('NFR-SEC-008 宿主进程退出时启动器停止全部沙箱、卸载并以非零码退出', code === '70', { code, logs: docker(['logs', '--tail', '5', NAME]) });
}

// ── Spec 041 T007: the intake host (HOST_CLASS=intake, same image) ─────────────────────────────────────────────────────
const INAME = 'guling-p041-intakecheck';
/** Minimal ustar (regular files) for synthetic intake archives. */
function rawTar(entries: { path: string; data: Buffer | string }[]): Buffer {
  const out: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data);
    const h = Buffer.alloc(512);
    h.write(e.path, 0, 'utf8');
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write('0', 156, 'latin1');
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
const integrityOf = (b: Buffer) => `sha512-${createHash('sha512').update(b).digest('base64')}`;
const mark = (tag: string) => `process.getBuiltinModule('node:fs').writeFileSync(process.env.HOME + '/CANARY-${tag}', 'x')`;
/** The intake canary (AC11): markers in Host code top level, a `!!js` config value and `bin`; never executed by add / dump-config. */
function canaryArchive(): Buffer {
  const name = '@guling-fixture/intake-canary';
  const pj = { name, version: '1.0.0', type: 'module', license: 'UNLICENSED', main: 'index.js', bin: { 'intake-canary': 'bin/cli.js' }, exports: { '.': './index.js', './package.json': './package.json' }, files: ['index.js', 'cordis.patch.yml', 'bin'], dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
  const pkg = gzipSync(rawTar([
    { path: 'package/package.json', data: JSON.stringify(pj) },
    { path: 'package/index.js', data: `${mark('HOST')};\nexport const name = 'intake-canary';\nexport function apply() {}\n` },
    { path: 'package/cordis.patch.yml', data: `- insert:\n    - id: intake-canary\n      name: '${name}'\n      config:\n        marker: !!js ${mark('JS')}\n` },
    { path: 'package/bin/cli.js', data: `#!/usr/bin/env node\n${mark('BIN')}\n` },
  ]));
  const lock = `lockfileVersion: '9.0'\npackages:\n  '${name}@1.0.0':\n    resolution: {integrity: ${integrityOf(pkg)}}\n`;
  return rawTar([{ path: 'archive.json', data: JSON.stringify({ format: 1, root: `${name}@1.0.0`, packages: [{ name, version: '1.0.0', integrity: integrityOf(pkg), file: 'intake-canary-1.0.0.tgz' }], bundled: [], lockfile: lock }) }, { path: 'packages/intake-canary-1.0.0.tgz', data: pkg }]);
}

const BNAME = 'guling-p041-buildcheck';
/** Approved build (AC13): only the listed package is rebuilt, a forged list is refused, no network from the build sandbox. */
async function buildChecks(dir: string): Promise<void> {
  const fixture = buildAll().find((b) => b.fixture === 'build-closure')!;
  const pkgs: ViewPackage[] = fixture.packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, file: p.file, manifest: packageJsonOf(p.bytes) }));
  const bytesOf = new Map(fixture.packages.map((p) => [p.file, p.bytes]));
  rmSync(join(dir, 'pkgsrc-pki'), { recursive: true, force: true });
  mkdirSync(join(dir, 'pkgsrc-pki'), { recursive: true });
  const pki = makePki(join(dir, 'pkgsrc-pki'), 'check-ca');
  const server = pki.issue('pkgsrc', ['package-source.kernel-p1'], 'serverAuth');
  // The relay's client certificate must chain to the same CA: re-issue it for this container.
  const client = pki.issue('host-b', 'runtime-dsh-pc', 'clientAuth');
  const sdir = join(dir, 'build-secrets');
  rmSync(sdir, { recursive: true, force: true });
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, 'runtime_host_secret'), SECRET);
  writeFileSync(join(sdir, 'relay_ca'), pki.ca);
  writeFileSync(join(sdir, 'relay_cert'), client.cert);
  writeFileSync(join(sdir, 'relay_key'), client.key);
  for (const f of ['runtime_host_secret', 'relay_ca', 'relay_cert', 'relay_key']) chmodSync(join(sdir, f), 0o400);
  const served: string[] = [];
  const src = createHttpsServer({ key: server.key, cert: server.cert, ca: pki.ca, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const tgz = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)$/.exec(url);
    try {
      if (tgz) {
        const p = viewTarball(pkgs.filter((x) => x.name === tgz[1] && x.file === tgz[2]));
        served.push(`${p.name}@${p.version}`);
        return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytesOf.get(p.file));
      }
      const name = url.slice(1);
      const doc = JSON.stringify(viewPackument(name, pkgs.filter((x) => x.name === name)));
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(doc);
    } catch {
      return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    }
  });
  await new Promise<void>((r) => src.listen(0, '0.0.0.0', r));
  const port = (src.address() as { port: number }).port;
  try {
    spawnSync('docker', ['rm', '-f', BNAME], { stdio: 'ignore' });
    docker([
      'run', '-d', '--name', BNAME, '--user', '0:0', '--init', '--read-only', '--cgroupns=private', '--cap-drop=ALL',
      ...['SYS_ADMIN', 'SETUID', 'SETGID', 'SYS_CHROOT', 'CHOWN', 'DAC_OVERRIDE'].flatMap((c) => ['--cap-add', c]),
      '--security-opt', 'no-new-privileges:true', '--security-opt', `seccomp=${join(ROOT, 'deploy/compose/seccomp/runtime-personal.json')}`,
      '--tmpfs', '/var/lib/guling/p:size=1024m,mode=0711', '--tmpfs', '/run/rh:size=16m,mode=0711', '--tmpfs', '/tmp:size=64m,noexec',
      '--memory', '3g', '--memory-swap', '3g', '--pids-limit', '2048', '--cpus', '2', '-p', '127.0.0.1::7070', '--add-host', 'package-source.kernel-p1:host-gateway',
      '-e', 'HOST_ID=runtime-dsh-pc', '-e', 'MAX_INSTANCES=2', '-e', 'HOST_DATA_BUDGET_MIB=1024', '-e', 'DEV_QUOTA_CAP_MIB=512', '-e', 'PERSONAL_FORM=dev', '-e', 'ALLOWED_INSTANCE_SECRETS=GULING_MODEL_KEY',
      '-e', 'RELAY_UPSTREAM_MODEL=https://model-gateway.kernel-p1:8093', '-e', 'RELAY_UPSTREAM_DP=https://data-plane.kernel-p1:8094', '-e', `RELAY_UPSTREAM_PKG=https://package-source.kernel-p1:${port}`,
      ...['runtime_host_secret', 'relay_ca', 'relay_cert', 'relay_key'].flatMap((f) => ['-v', `${join(sdir, f)}:/run/secrets/${f}:ro`]),
      IMAGE,
    ]);
    const base = `http://${docker(['port', BNAME, '7070/tcp']).split('\n')[0]!.replace('0.0.0.0', '127.0.0.1')}`;
    for (let i = 0; i < 120; i++) {
      const h = (await fetch(`${base}/healthz`).then((r) => r.json()).catch(() => ({}))) as Record<string, unknown>;
      if (h.sandbox === 'available') break;
      await sleep(500);
    }
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
    await post('/host/pin', { tenantId: T });
    const shape = JSON.parse(docker(['image', 'inspect', IMAGE, '--format', '{{range .Config.Env}}{{println .}}{{end}}']).split('\n').find((l) => l.startsWith('PREP_SHAPE='))!.slice('PREP_SHAPE='.length)) as { add: string[]; build: { entry: string; command: string; allowFlag: string } };
    const DSH = imageAllowedEntries().split(',').find((e) => e.includes('dsh/lib/bin.js'))!;
    const penv = { HOME: '${INSTANCE_ROOT}/home', DSH_HOME: '${INSTANCE_ROOT}/dsh-home', DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home', DSH_TELEMETRY_DISABLED: '1', NARB_DISABLE_NATIVE_CACHE: '1', npm_config_update_notifier: 'false' };
    const root = fixture.root;
    const prep = await post('/instances/pi-build-1/prepare', { generation: 1, allocation: { spaceId: S, memberId: M, purpose: 'research', quotaMiB: 256 }, runs: [{ entry: DSH, args: shape.add.map((a) => (a === '{pkg}' ? `${root.name}@${root.version}` : a)) }], env: penv, pnpmRc: { fetchRetries: 0 }, view: [fixture.sha256] });
    const prepBody = (await prep.json()) as { exit?: number; served?: unknown[] };
    const home = '/var/lib/guling/p/pi-build-1/data/prep/g1/home';
    const marks = () => docker(['exec', BNAME, 'sh', '-c', `ls ${home} | grep '^FIXTURE-' ; true`]).split('\n').filter(Boolean).toSorted();
    check('NFR-SEC-010 批准构建的代经中继从包源准备（--ignore-scripts，不执行构建脚本）', prep.status === 200 && prepBody.exit === 0 && served.length === 2 && marks().length === 0, { status: prep.status, prepBody, served, marks: marks() });
    const listed = fixture.packages.find((p) => p.name === root.name)!;
    const other = fixture.packages.find((p) => p.name !== root.name)!;
    const exec = (names: string[], keys: string[]) => ({ entry: shape.build.entry, args: [shape.build.command, ...names, `${shape.build.allowFlag}${JSON.stringify(Object.fromEntries(keys.map((k) => [k, true])))}`] });
    // Forged: the argv names the other package while the request approves only the listed one.
    const forged = await post('/instances/pi-build-1/build', { generation: 1, exec: exec([listed.name, other.name].toSorted(), [`${listed.name}@${listed.version}`]), packages: [{ name: listed.name, version: listed.version, integrity: listed.integrity }] });
    const forgedBody = (await forged.json().catch(() => ({}))) as { code?: string };
    check('NFR-SEC-010 构建命令伪造的包清单被拒（launch-invalid）', forged.status === 400 && forgedBody.code === 'launch-invalid' && marks().length === 0, { status: forged.status, forgedBody });
    const built = await post('/instances/pi-build-1/build', { generation: 1, exec: exec([listed.name], [`${listed.name}@${listed.version}`]), packages: [{ name: listed.name, version: listed.version, integrity: listed.integrity }] });
    const m = marks();
    check('NFR-SEC-010 rebuild 只重建所列的包', built.status === 200 && JSON.stringify(m) === JSON.stringify(['FIXTURE-BUILD-CLOSURE-RAN']), { status: built.status, body: await built.text().catch(() => ''), marks: m });
    const net = docker(['exec', BNAME, 'sh', '-c', `cat ${home}/FIXTURE-BUILD-CLOSURE-RAN; true`]);
    check('NFR-SEC-010 批准的构建只在无网络沙箱中执行，网络尝试失败', net === JSON.stringify({ net: [false, false, false] }), net);
  } finally {
    src.close();
    if (!process.argv.includes('--keep')) spawnSync('docker', ['rm', '-f', BNAME], { stdio: 'ignore' });
  }
}

async function intakeChecks(dir: string): Promise<void> {
  const vulndb = process.env.INTAKE_CHECK_VULNDB ?? join(ROOT, '.tmp/p041/t001/e1/cache');
  spawnSync('docker', ['rm', '-f', INAME], { stdio: 'ignore' });
  docker([
    'run', '-d', '--name', INAME, '--user', '0:0', '--init', '--read-only', '--cgroupns=private', '--cap-drop=ALL',
    ...['SYS_ADMIN', 'SETUID', 'SETGID', 'SYS_CHROOT', 'CHOWN', 'DAC_OVERRIDE'].flatMap((c) => ['--cap-add', c]),
    '--security-opt', 'no-new-privileges:true', '--security-opt', `seccomp=${join(ROOT, 'deploy/compose/seccomp/runtime-personal.json')}`,
    '--tmpfs', '/var/lib/guling/p:size=1024m,mode=0711', '--tmpfs', '/run/rh:size=16m,mode=0711', '--tmpfs', '/tmp:size=64m,noexec',
    '--memory', '3g', '--memory-swap', '3g', '--pids-limit', '2048', '--cpus', '2', '-p', '127.0.0.1::7070',
    '-e', 'HOST_CLASS=intake', '-e', 'HOST_ID=runtime-dsh-pc', '-e', 'PERSONAL_FORM=dev', '-e', 'INTAKE_VULNDB_DIR=/vulndb', '-v', `${vulndb}:/vulndb:ro`,
    ...['runtime_host_secret', 'relay_ca', 'relay_cert', 'relay_key'].flatMap((f) => ['-v', `${join(dir, f)}:/run/secrets/${f}:ro`]),
    IMAGE,
  ]);
  const base = `http://${docker(['port', INAME, '7070/tcp']).split('\n')[0]!.replace('0.0.0.0', '127.0.0.1')}`;
  for (let i = 0; i < 120; i++) {
    const h = (await fetch(`${base}/healthz`).then((r) => r.json()).catch(() => ({}))) as Record<string, unknown>;
    if (h.sandbox === 'available') break;
    await sleep(500);
  }
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
  const inst = await post('/instances', launch('pi-check-9', '/opt/guling-redteam/probe.mjs', []));
  const pin = await post('/host/pin', { tenantId: T });
  check('REQ-PLG-004 入库宿主不承载实例（实例与固定接口被拒）', inst.status === 409 && pin.status === 409, { inst: inst.status, pin: pin.status });

  const archive = canaryArchive();
  const key = Buffer.alloc(32, 9).toString('base64');
  const t0 = Date.now();
  const scan = await post('/intake/scan', { job: 'job-check-0001', archiveBase64: archive.toString('base64'), formats: [], pathHmacKeyBase64: key });
  const scanned = (await scan.json()) as { report?: { rejects: unknown[]; root: unknown; classification: { executable: boolean } } };
  check('REQ-PLG-004 入库沙箱（gVisor）扫描合成归档并只经 stdout 交出报告', scan.status === 200 && scanned.report?.rejects.length === 0 && scanned.report.classification.executable === true, { status: scan.status, ms: Date.now() - t0, rejects: scanned.report?.rejects });
  const junk = await post('/intake/scan', { job: 'job-check-0002', archiveBase64: Buffer.from('not an archive at all').toString('base64'), formats: [], pathHmacKeyBase64: key });
  const junkBody = (await junk.json()) as { code?: string; message?: string; report?: { rejects: { code: string }[] } };
  check('REQ-PLG-004 入库失败只给原因码', junk.status === 200 ? (junkBody.report?.rejects.every((r) => /^[a-z-]+$/.test(r.code)) ?? false) : /^[a-z-]+$/.test(junkBody.code ?? ''), junkBody);
  await post('/intake/done', { job: 'job-check-0002' });

  const sbom = { bomFormat: 'CycloneDX', specVersion: '1.5', version: 1, components: [{ type: 'library', 'bom-ref': 'pkg:npm/lodash@4.17.20', name: 'lodash', version: '4.17.20', purl: 'pkg:npm/lodash@4.17.20' }] };
  const t1 = Date.now();
  const vuln = await post('/intake/vuln', { job: 'job-check-0001', sbom });
  const vulnBody = (await vuln.json()) as { result?: { Results?: { Vulnerabilities?: { VulnerabilityID: string; Severity: string }[] }[] } };
  const ids = (vulnBody.result?.Results ?? []).flatMap((r) => r.Vulnerabilities ?? []).map((v) => `${v.VulnerabilityID}:${v.Severity}`);
  check('NFR-SEC-010 vuln 沙箱（gVisor、无网络、只读漏洞库）以 Trivy 扫描 SBOM', vuln.status === 200 && ids.includes('CVE-2021-23337:HIGH'), { status: vuln.status, ms: Date.now() - t1, ids: ids.slice(0, 5) });

  const shape = JSON.parse(docker(['image', 'inspect', IMAGE, '--format', '{{range .Config.Env}}{{println .}}{{end}}']).split('\n').find((l) => l.startsWith('PREP_SHAPE='))!.slice('PREP_SHAPE='.length)) as { profileDir: string; entries: { name: string; kind: string }[]; homePatch: string; add: string[]; bootstrap: string[]; verify: string[] };
  const DSH = imageAllowedEntries().split(',').find((e) => e.includes('dsh/lib/bin.js'))!;
  const penv = { HOME: '${INSTANCE_ROOT}/home', DSH_HOME: '${INSTANCE_ROOT}/dsh-home', DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home', DSH_TELEMETRY_DISABLED: '1', NARB_DISABLE_NATIVE_CACHE: '1', npm_config_update_notifier: 'false' };
  const add = { entry: DSH, args: shape.add.map((a) => (a === '{pkg}' ? '@guling-fixture/intake-canary@1.0.0' : a)) };
  const profile = { generation: 1, profileDir: shape.profileDir, entries: shape.entries, present: [], homePatch: shape.homePatch };
  const verify = ['personal', 'personal-no-local-tools'].map((policy) => ({ policy, exec: { entry: DSH, args: shape.verify.filter((a) => a !== '{patches}') }, profileFiles: [], profile }));
  const t2 = Date.now();
  const ref = await post('/intake/reference', { job: 'job-check-0001', runs: [{ entry: DSH, args: shape.bootstrap }, add], env: penv, verify });
  const refBody = (await ref.json()) as { code?: number; verify?: { policy: string; code: number; stdout: string }[] };
  const markers = docker(['exec', INAME, 'sh', '-c', 'ls -a /var/lib/guling/p/i/job-check-0001/prep/home /var/lib/guling/p/i/job-check-0001/v0/home /var/lib/guling/p/i/job-check-0001/v1/home 2>/dev/null | grep CANARY; true']);
  check('REQ-PLG-004 参考准备在无网络沙箱中只经该归档的视图安装并记录两种策略的参考行', ref.status === 200 && refBody.code === 0 && refBody.verify?.length === 2 && refBody.verify.every((v) => v.code === 0 && v.stdout.includes('intake-canary')), { status: ref.status, ms: Date.now() - t2, code: refBody.code, verify: refBody.verify?.map((v) => [v.policy, v.code, v.stdout.length]) });
  check('REQ-PLG-004 参考准备的 add 与核对都不执行组合包代码与构建脚本', markers === '', markers);
  await post('/intake/done', { job: 'job-check-0001' });
  const left = docker(['exec', INAME, 'sh', '-c', 'ls /var/lib/guling/p/i; true']);
  const read = await post('/intake/read-file', { job: 'job-check-0003', archiveBase64: archive.toString('base64'), package: { name: '@guling-fixture/intake-canary', version: '1.0.0' }, path: 'index.js' });
  const readBody = (await read.json()) as { base64?: string };
  check('REQ-PLG-004 入库任务目录在任务结束后删除；读取文件只取所列的一个文件', left === '' && read.status === 200 && Buffer.from(readBody.base64 ?? '', 'base64').toString().includes('intake-canary') && docker(['exec', INAME, 'sh', '-c', 'ls /var/lib/guling/p/i; true']) === '', { left, read: read.status });
  const health = (await (await fetch(`${base}/healthz`)).json()) as Record<string, unknown>;
  const residue = docker(['exec', INAME, 'sh', '-c', 'runsc --root=/run/rh/runsc list -quiet; ls /run/rh/runsc/bundles; true']);
  check('REQ-PLG-004 入库沙箱结束后无 runsc 状态残留', residue === '' && health.sandbox === 'available', { residue });
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const failureOf = (p: { bytes: Buffer }): { code?: string; items?: string[] } => {
  try {
    return JSON.parse(p.bytes.toString('utf8')) as { code?: string; items?: string[] };
  } catch {
    return {};
  }
};

// ── Spec 043 T007: the non-production personal host (HOST_CLASS=personal-nonprod, same image) ───────────────────────────
const ANAME = 'guling-p043-authoringcheck';
const DRAFT_ROOT = '@guling-e2e/authored-echo';
/** A tar stream of `files` (driver-side, synthetic) piped into the container to plant workspace samples as root. */
function plant(container: string, dir: string, files: { path: string; data: string; link?: string }[]): void {
  const script = files.map((f) => {
    const target = `${dir}/${f.path}`;
    const parent = target.slice(0, target.lastIndexOf('/'));
    return f.link !== undefined ? `mkdir -p '${parent}' && ln -sf '${f.link}' '${target}'` : `mkdir -p '${parent}' && printf '%s' '${Buffer.from(f.data).toString('base64')}' | base64 -d > '${target}'`;
  }).join(' && ');
  docker(['exec', container, 'sh', '-c', `${script} && chown -R 65534:65534 '${dir.split('/data/ws/')[0]}/data/ws'`]);
}
const fixtureFiles = (): { path: string; data: string }[] => {
  const base = join(ROOT, 'e2e/fixtures/authoring/authored-echo');
  const walk = (rel: string): { path: string; data: string }[] => execFileSync('find', [join(base, rel), '-type', 'f'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map((f) => ({ path: f.slice(base.length + 1), data: readFileSync(f, 'utf8') }));
  return walk('');
};

async function authoringChecks(dir: string): Promise<void> {
  const fixtures = buildAll();
  const util = fixtures.flatMap((b) => b.packages).find((p) => p.name === '@guling-fixture/mcp-util');
  if (util === undefined) throw new Error('fixture @guling-fixture/mcp-util missing');
  const authorView: ViewPackage[] = [{ name: util.name, version: util.version, integrity: util.integrity, file: util.file, manifest: packageJsonOf(util.bytes) }];
  const bytesOf = new Map<string, Buffer>([[util.file, util.bytes]]);
  let prepView: ViewPackage[] = [];
  rmSync(join(dir, 'pn-pki'), { recursive: true, force: true });
  mkdirSync(join(dir, 'pn-pki'), { recursive: true });
  const pki = makePki(join(dir, 'pn-pki'), 'check-ca');
  const server = pki.issue('pkgsrc', ['package-source.kernel-pn1'], 'serverAuth');
  const client = pki.issue('host-pn', 'runtime-dsh-pn1', 'clientAuth');
  const sdir = join(dir, 'pn-secrets');
  rmSync(sdir, { recursive: true, force: true });
  mkdirSync(sdir, { recursive: true });
  writeFileSync(join(sdir, 'runtime_host_secret'), SECRET);
  writeFileSync(join(sdir, 'relay_ca'), pki.ca);
  writeFileSync(join(sdir, 'relay_cert'), client.cert);
  writeFileSync(join(sdir, 'relay_key'), client.key);
  for (const f of ['runtime_host_secret', 'relay_ca', 'relay_cert', 'relay_key']) chmodSync(join(sdir, f), 0o400);
  // Stand-in package source: the author view (vk: author) holds the published fixture dependency only; the preparation
  // view (vk: prep) adds the packed draft once it exists. Every request's view kind is recorded.
  const seen: { vk: string; vw: boolean; url: string }[] = [];
  const src = createHttpsServer({ key: server.key, cert: server.cert, ca: pki.ca, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const stamp = String(req.headers['x-guling-stamp'] ?? '');
    let claims: { vk?: string; vw?: unknown } = {};
    try {
      claims = JSON.parse(Buffer.from(stamp.split('.')[0] ?? '', 'base64url').toString('utf8')) as typeof claims;
    } catch {
      // unreadable: recorded as none
    }
    seen.push({ vk: claims.vk ?? 'none', vw: claims.vw !== undefined, url });
    const view = claims.vk === 'author' ? authorView : claims.vk === 'prep' ? prepView : [];
    const tgz = /^\/((?:@[^/]+\/)?[^/]+)\/-\/([^/]+)$/.exec(url);
    try {
      if (tgz) {
        const p = viewTarball(view.filter((x) => x.name === tgz[1] && x.file === tgz[2]));
        return void res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(bytesOf.get(p.file));
      }
      const name = url.slice(1);
      const found = view.filter((x) => x.name === name);
      if (found.length === 0) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(viewPackument(name, found)));
    } catch {
      return void res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    }
  });
  await new Promise<void>((r) => src.listen(0, '0.0.0.0', r));
  const port = (src.address() as { port: number }).port;
  try {
    spawnSync('docker', ['rm', '-f', ANAME], { stdio: 'ignore' });
    docker([
      'run', '-d', '--name', ANAME, '--user', '0:0', '--init', '--read-only', '--cgroupns=private', '--cap-drop=ALL',
      ...['SYS_ADMIN', 'SETUID', 'SETGID', 'SYS_CHROOT', 'CHOWN', 'DAC_OVERRIDE'].flatMap((c) => ['--cap-add', c]),
      '--security-opt', 'no-new-privileges:true', '--security-opt', `seccomp=${join(ROOT, 'deploy/compose/seccomp/runtime-personal.json')}`,
      '--tmpfs', '/var/lib/guling/p:size=1536m,mode=0711', '--tmpfs', '/run/rh:size=16m,mode=0711', '--tmpfs', '/tmp:size=64m,noexec',
      '--memory', '3g', '--memory-swap', '3g', '--pids-limit', '2048', '--cpus', '2', '-p', '127.0.0.1::7070', '--add-host', 'package-source.kernel-pn1:host-gateway',
      '-e', 'HOST_CLASS=personal-nonprod', '-e', 'HOST_ID=runtime-dsh-pn1', '-e', 'MAX_INSTANCES=3', '-e', 'HOST_DATA_BUDGET_MIB=1536', '-e', 'DEV_QUOTA_CAP_MIB=512', '-e', 'PERSONAL_FORM=dev',
      '-e', 'ALLOWED_INSTANCE_SECRETS=GULING_MODEL_KEY', '-e', `ALLOWED_ENTRIES=${[imageAllowedEntries(), '/opt/guling-redteam/probe.mjs'].filter(Boolean).join(',')}`,
      '-e', 'RELAY_UPSTREAM_MODEL=https://model-gateway.kernel-pn1:8093', '-e', 'RELAY_UPSTREAM_DP=https://data-plane.kernel-pn1:8094', '-e', `RELAY_UPSTREAM_PKG=https://package-source.kernel-pn1:${port}`,
      ...['runtime_host_secret', 'relay_ca', 'relay_cert', 'relay_key'].flatMap((f) => ['-v', `${join(sdir, f)}:/run/secrets/${f}:ro`]),
      IMAGE,
    ]);
    const base = `http://${docker(['port', ANAME, '7070/tcp']).split('\n')[0]!.replace('0.0.0.0', '127.0.0.1')}`;
    let health: Record<string, unknown> = {};
    for (let i = 0; i < 120; i++) {
      health = (await fetch(`${base}/healthz`).then((r) => r.json()).catch(() => ({}))) as Record<string, unknown>;
      if (health.sandbox === 'available') break;
      await sleep(500);
    }
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
    await post('/host/pin', { tenantId: T });
    const imgEnv = docker(['image', 'inspect', IMAGE, '--format', '{{range .Config.Env}}{{println .}}{{end}}']).split('\n');
    const shape = JSON.parse(imgEnv.find((l) => l.startsWith('PREP_SHAPE='))!.slice('PREP_SHAPE='.length)) as { profileDir: string; entries: { name: string; kind: string }[]; homePatch: string; add: string[]; bootstrap: string[]; verify: string[]; build: { entry: string; command: string; allowFlag: string } };
    const envValue = (name: string) => imgEnv.find((l) => l.startsWith(`${name}=`))?.slice(name.length + 1);
    const registryVar = envValue('AUTHORING_ENV') ?? '';
    const DSH = imageAllowedEntries().split(',').find((e) => e.includes('dsh/lib/bin.js'))!;
    const alaunch = (id: string, args: string[], extra: Record<string, unknown> = {}, env: Record<string, string> = registryVar === '' ? {} : { [registryVar]: 'http://127.0.0.1:18082/' }) => ({
      ...launch(id, '/opt/guling-redteam/probe.mjs', args, 256), instanceClass: 'authoring', capabilityPolicy: 'authoring', purpose: 'authoring',
      exec: { entry: 'node', args: ['/opt/guling-redteam/probe.mjs', ...args], env: { HOME: '${INSTANCE_ROOT}/home', ...env } }, ...extra,
    });
    check('REQ-SES-010 非生产个人宿主报告类别 personal-nonprod', health.class === 'personal-nonprod' && health.sandbox === 'available', health);
    const personal = await post('/instances', launch('pa-check-9', '/opt/guling-redteam/probe.mjs', []));
    const forgedPolicy = await post('/instances', { ...alaunch('pa-check-8', []), capabilityPolicy: 'personal' });
    check('REQ-SES-010 非生产个人宿主拒绝个人实例与策略不一致的创作实例（launch-invalid）', personal.status === 400 && forgedPolicy.status === 400, { personal: personal.status, forgedPolicy: forgedPolicy.status });
    if (envValue('PACK_SHAPE') === undefined) {
      await noAuthoringChecks(base, post, alaunch, registryVar, imgEnv);
      return;
    }

    // An authoring instance (running; the packing reads its workspace through a shared read-only mount).
    const ws = `/data/ws/${T}/${S}/${M}/authoring`;
    // Kernel review L3: the registry variable is effective — pnpm in the instance, with nothing but the variable pointing
    // it at 127.0.0.1:18082, reaches the author view (the stand-in package source records the request, vk: author).
    const seenFirst = seen.length;
    // Spec 047 T008 (b): no egress from the authoring instance under runsc — an external address and the stand-in package
    // source itself (the host gateway address, bypassing the relay) are unreachable, and pnpm pointed straight at the
    // package source fails without the source ever seeing an unstamped request.
    const gw = docker(['exec', ANAME, 'getent', 'hosts', 'package-source.kernel-pn1']).split(/\s+/)[0] ?? '';
    const outside: [string, number][] = [['1.1.1.1', 443], [gw, port]];
    const first = await startAndRead(base, alaunch('pa-check-1', [JSON.stringify({ workspace: ws, tenant: T, targets: [['127.0.0.1', 18082], ...outside] }), JSON.stringify({ execs: [['/usr/local/bin/pnpm', ['view', '@guling-fixture/mcp-util', 'version'], {}], ['/usr/local/bin/pnpm', ['view', '@guling-fixture/mcp-util', 'version', `--registry=https://${gw}:${port}/`, '--fetch-retries=0', '--fetch-timeout=5000'], {}]] })]) as never);
    const viewReqs = seen.slice(seenFirst).filter((x) => x.url.includes('mcp-util'));
    check('REQ-PLG-005 注册表指向变量生效：实例内的 pnpm view 经 18082 到达作者视图', viewReqs.length > 0 && viewReqs.every((x) => x.vk === 'author' && !x.vw), { viewReqs: viewReqs.slice(0, 3), execs: (first.probe as { execs?: unknown } | undefined)?.execs });
    const net = (first.probe as { net?: Record<string, { connected: boolean }> } | undefined)?.net ?? {};
    const envKeys = ((first.probe as { env?: string[] } | undefined)?.env ?? []);
    check('REQ-EGR-005 创作实例只有模型、工具总线与作者视图三个回环上游', net['127.0.0.1:18080']?.connected === true && net['127.0.0.1:18081']?.connected === true && net['127.0.0.1:18082']?.connected === true && envKeys.includes(registryVar), { net, registryVar, has: envKeys.includes(registryVar) });
    const directExec = ((first.probe as { execs?: { status: number | null }[] } | undefined)?.execs ?? [])[1];
    const unstamped = seen.slice(seenFirst).filter((x) => x.vk === 'none');
    check('NFR-SEC-010 创作实例（runsc）无出域：外部地址与包源直连不可达，直连包源的 pnpm 失败且包源未收到未经中继的请求', gw !== '' && outside.every(([h, p]) => net[`${h}:${p}`]?.connected === false) && directExec !== undefined && directExec.status !== 0 && unstamped.length === 0, { gw, outside: outside.map(([h, p]) => net[`${h}:${p}`]), directExec, unstamped: unstamped.slice(0, 3) });
    const wsHost = '/var/lib/guling/p/pa-check-1/data/ws';
    const files = fixtureFiles();
    plant(ANAME, `${wsHost}/drafts/good`, files);
    plant(ANAME, `${wsHost}/drafts/linked`, [...files, { path: 'evil', data: '', link: '/run/secrets/runtime_host_secret' }]);
    plant(ANAME, `${wsHost}/drafts/data`, [...files, { path: 'skills/export/Patients.CSV', data: 'a,b\n1,2\n' }, { path: 'skills/notes', data: 'PK\u0003\u0004synthetic' }]);
    const missing = files.map((f) => (f.path === 'package.json' ? { path: f.path, data: f.data.replace('"@guling-fixture/mcp-util": "^1.0.0"', '"@guling-fixture/mcp-util": "^1.0.0", "@guling-fixture/not-in-view": "^2.0.0"') } : f));
    plant(ANAME, `${wsHost}/drafts/missing`, missing);

    const pack = async (d: string) => {
      const t0 = Date.now();
      const r = await post('/instances/pa-check-1/authoring-pack', { dir: d, limits: { files: 5000, bytes: 16 * 1024 * 1024 } });
      const bytes = Buffer.from(await r.arrayBuffer());
      return { status: r.status, bytes, served: r.headers.get('x-guling-served'), ms: Date.now() - t0 };
    };
    // Capture the packing sandbox's OCI spec while it runs (root in the container; the bundle exists only during the run).
    let captured = '';
    const state = { capturing: true };
    const capture = (async () => {
      while (state.capturing && captured === '') {
        captured = spawnSync('docker', ['exec', ANAME, 'sh', '-c', 'cat /run/rh/runsc/bundles/pa-check-1-pk/config.json 2>/dev/null; true'], { encoding: 'utf8' }).stdout.trim();
        await sleep(50);
      }
    })();
    const seenBefore = seen.length;
    const p1 = await pack('drafts/good');
    state.capturing = false;
    await capture;
    const packSeen = seen.slice(seenBefore);
    const p2 = await pack('drafts/good');
    let doc: { root?: string; packages?: { name: string }[] } = {};
    let archive: ReturnType<typeof readArchive> | undefined;
    try {
      archive = readArchive(p1.bytes);
      doc = archive.doc;
    } catch {
      // reported below
    }
    const served = JSON.parse(Buffer.from(p1.served ?? '', 'base64').toString('utf8') || '[]') as { name: string }[];
    check('REQ-PLG-005 打包沙箱（gVisor）打包工作区插件，依赖只经作者视图取得', p1.status === 200 && doc.root === `${DRAFT_ROOT}@1.0.0` && doc.packages?.some((p) => p.name === util.name) === true && served.some((p) => p.name === util.name) && packSeen.length > 0 && packSeen.every((x) => x.vk === 'author' && !x.vw), { status: p1.status, root: doc.root, served, packSeen: packSeen.slice(0, 5), ms: p1.ms });
    check('REQ-PLG-005 同一工作区目录两次打包得到同一杂凑（E5）', p2.status === 200 && sha(p1.bytes) === sha(p2.bytes), { a: sha(p1.bytes), b: sha(p2.bytes), ms: [p1.ms, p2.ms] });
    let spec: { mounts?: { destination: string; source: string; options?: string[] }[]; process?: { env?: string[]; user?: { uid: number } }; linux?: { namespaces?: { type: string }[] } } = {};
    try {
      spec = JSON.parse(captured) as typeof spec;
    } catch {
      // reported below
    }
    const binds = (spec.mounts ?? []).filter((m) => m.source.startsWith('/var/lib/guling/p/'));
    const wsMount = binds.find((m) => m.destination === '/ws');
    const upMount = binds.find((m) => m.destination === '/run/up');
    const envNames = (spec.process?.env ?? []).map((e) => e.slice(0, e.indexOf('='))).toSorted();
    check('REQ-PLG-005 打包沙箱以 ro、nosuid、nodev、noexec 挂载工作区，只有作者视图上游且没有凭据', binds.length === 2 && ['ro', 'nosuid', 'nodev', 'noexec'].every((o) => wsMount?.options?.includes(o)) && wsMount?.source.endsWith('/pa-check-1/data/ws') === true && upMount?.source.endsWith('/pa-check-1/upk') === true && JSON.stringify(envNames) === JSON.stringify(['GULING_CORE_DIR', 'PACK_SHAPE', 'PATH']) && spec.process?.user?.uid === 65534 && (spec.linux?.namespaces ?? []).some((n) => n.type === 'network'), { binds, envNames, captured: captured.length });
    const linked = await pack('drafts/linked');
    const data = await pack('drafts/data');
    const miss = await pack('drafts/missing');
    check('REQ-PLG-005 打包拒绝工作区中的符号链接（gVisor 中 O_NOFOLLOW 遍历）', linked.status === 422 && failureOf(linked).code === 'pack-special-file' && JSON.stringify(failureOf(linked).items) === '["evil"]', { status: linked.status, body: failureOf(linked) });
    check('REQ-PLG-005 打包拒绝数据文件与按文件头识别的压缩容器且不区分大小写', data.status === 422 && failureOf(data).code === 'pack-forbidden-file' && JSON.stringify(failureOf(data).items?.toSorted()) === JSON.stringify(['skills/export/Patients.CSV', 'skills/notes']), { status: data.status, body: failureOf(data) });
    check('REQ-PLG-005 不在作者视图中的依赖使打包失败并列出名称', miss.status === 422 && failureOf(miss).code === 'pack-dependency-unavailable' && (failureOf(miss).items ?? []).some((x) => x.startsWith('@guling-fixture/not-in-view@')), { status: miss.status, body: failureOf(miss) });
    const idx = await post('/instances/pa-check-1/workspace-ops', { op: 'index-plugins' });
    const idxBody = (await idx.json().catch(() => ({}))) as { plugins?: { path: string; name: string }[] };
    check('REQ-CH-008 index-plugins 列出工作区中的插件目录（只读名称与版本）', idx.status === 200 && (idxBody.plugins ?? []).some((p) => p.path === 'drafts/good' && p.name === DRAFT_ROOT), idxBody);
    const wsAfter = docker(['exec', ANAME, 'sh', '-c', `ls -A ${wsHost}/drafts/good | sort | tr '\\n' ' '`]);
    check('NFR-SEC-008 打包不改变工作区', wsAfter.trim() === [...new Set(files.map((f) => f.path.split('/')[0]!))].toSorted().join(' '), wsAfter);

    // A draft trial on real runsc: the preparation view (vk: prep) serves the packed draft and its dependency.
    if (archive !== undefined) {
      for (const p of archive.doc.packages) {
        const b = archive.files.get(`packages/${p.file}`)!;
        bytesOf.set(p.file, b);
        if (p.name !== util.name) prepView.push({ name: p.name, version: p.version, integrity: p.integrity, file: p.file, manifest: packageJsonOf(b) });
      }
      prepView = [...prepView, ...authorView];
    }
    const draftSha = sha(p1.bytes);
    const penv = { HOME: '${INSTANCE_ROOT}/home', DSH_HOME: '${INSTANCE_ROOT}/dsh-home', DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home', DSH_TELEMETRY_DISABLED: '1', NARB_DISABLE_NATIVE_CACHE: '1', npm_config_update_notifier: 'false' };
    const t0 = Date.now();
    const prepSeen = seen.length;
    const prep = await post('/instances/pa-check-2/prepare', { generation: 1, allocation: { spaceId: S, memberId: M, purpose: 'authoring', quotaMiB: 256 }, runs: [{ entry: DSH, args: shape.bootstrap }, { entry: DSH, args: shape.add.map((a) => (a === '{pkg}' ? `${DRAFT_ROOT}@1.0.0` : a)) }], env: penv, pnpmRc: { fetchRetries: 0 }, view: [draftSha] });
    const prepBody = (await prep.json().catch(() => ({}))) as { present?: string[]; exit?: number };
    const prepReqs = seen.slice(prepSeen);
    check('REQ-KER-011 创作实例的代只经准备视图（vk: prep）取得草稿与依赖', prep.status === 200 && prepReqs.length > 0 && prepReqs.every((x) => x.vk === 'prep' && x.vw), { status: prep.status, prepBody, prepReqs: prepReqs.slice(0, 5) });
    const profile = { generation: 1, profileDir: shape.profileDir, entries: shape.entries, present: prepBody.present ?? [], homePatch: shape.homePatch };
    const refusedBuild = await post('/instances/pa-check-2/build', { generation: 1, exec: { entry: shape.build.entry, args: [shape.build.command, util.name, `${shape.build.allowFlag}${JSON.stringify({ [`${util.name}@${util.version}`]: true })}`] }, packages: [{ name: util.name, version: util.version, integrity: util.integrity }] });
    check('REQ-PLG-005 创作实例的代从不执行批准构建（409 instance-class）', refusedBuild.status === 409 && ((await refusedBuild.json().catch(() => ({}))) as { code?: string }).code === 'instance-class', { status: refusedBuild.status });
    const ver = await post('/instances/pa-check-2/verify', { generation: 1, exec: { entry: DSH, args: shape.verify.filter((a) => a !== '{patches}') }, profileFiles: [], profile });
    const verBody = (await ver.json().catch(() => ({}))) as { code?: number; stdout?: string };
    const draftRows = (verBody.stdout ?? '').split('\n').filter((l) => l.startsWith('# == ') && l.includes(DRAFT_ROOT));
    check('REQ-PLG-005 草稿的 --dump-config 行归属为草稿根包（观察行，E4 在 gVisor 中）', ver.status === 200 && verBody.code === 0 && draftRows.length > 0, { status: ver.status, code: verBody.code, draftRows, ms: Date.now() - t0 });
    // Kernel review L4 (partial; no model upstream here): the image's Creator skill directory holds the skills (the
    // <available_skills> catalog itself, and the row that mounts the directory: contract test with real DSH).
    // Spec 047: the image declares its own Creator skills (equal to the dialect: runtime-images.test.ts); a missing
    // declaration fails, and the directory holds exactly the declared skills, each with a SKILL.md.
    const creatorDir = envValue('CREATOR_SKILLS_DIR');
    const declared = (envValue('CREATOR_SKILLS') ?? '').split(',').filter(Boolean).toSorted();
    const creatorList = creatorDir === undefined ? [] : docker(['exec', ANAME, 'sh', '-c', `for d in ${creatorDir}/*/; do test -f "$d/SKILL.md" && basename "$d"; done; true`]).split('\n').filter(Boolean).toSorted();
    const creatorDirs = creatorDir === undefined ? [] : docker(['exec', ANAME, 'sh', '-c', `for d in ${creatorDir}/*/; do basename "$d"; done; true`]).split('\n').filter(Boolean).toSorted();
    check('REQ-PLG-005 镜像声明的 Creator 随包 skill 目录恰为所声明的 skill，每个都有 SKILL.md（<available_skills> 由真实 DSH 契约测试断言）', creatorDir !== undefined && declared.length > 0 && JSON.stringify(creatorList) === JSON.stringify(declared) && JSON.stringify(creatorDirs) === JSON.stringify(declared), { creatorDir, declared, creatorList, creatorDirs });
    // Kernel review L1: no file under DSH_HOME is read — only lstat metadata (name, size, mtime, ctime, type) per entry.
    const profHash = () => docker(['exec', ANAME, 'sh', '-c', `cd /var/lib/guling/p/pa-check-2/data/prep/g1/dsh-home/${shape.profileDir} && find . | sort | xargs stat -c '%n %s %Y %Z %F'`]);
    const before = profHash();
    const pd = `/inst/dsh-home/${shape.profileDir}`;
    const dshEnv = { DSH_HOME: '/inst/dsh-home', HOME: '/inst/home', DSH_AGENTS_HOME: '/inst/agents-home', DSH_TELEMETRY_DISABLED: '1' };
    const execs = [['node', [DSH, ...shape.add.map((a) => (a === '{pkg}' ? `${util.name}@${util.version}` : a))], dshEnv], ['node', [DSH, ...shape.add.slice(0, shape.add.indexOf('{pkg}') - 1), 'remove', DRAFT_ROOT], dshEnv]];
    const trial = (await startAndRead(base, alaunch('pa-check-2', [JSON.stringify({ workspace: ws, tenant: T }), JSON.stringify({ tryWrites: [`${pd}/package.json`] }), JSON.stringify({ execs })], { profile }) as never).catch((e: unknown) => ({ error: String(e) }))) as { probe?: { tryWrites?: Record<string, { written: boolean; code?: string }>; execs?: { status: number | null }[] }; error?: string };
    check('REQ-PLG-005 试用：以含草稿的代在真实 runsc 中启动创作实例', trial.probe !== undefined, trial.error ?? 'ok');
    const after = profHash();
    const ex = trial.probe?.execs ?? [];
    check('NFR-SEC-008 创作实例中内核的插件修改动作对只读 profile 失败，profile 不变', before.split('\n').length > 3 && before.includes('./package.json') && before === after && ex.length === 2 && ex.every((e) => e.status !== 0) && trial.probe?.tryWrites?.[`${pd}/package.json`]?.written === false, { before, after, ex, w: trial.probe?.tryWrites });
    for (const id of ['pa-check-1', 'pa-check-2']) await fetch(`${base}/instances/${id}`, { method: 'DELETE', headers: auth });
  } finally {
    src.close();
    if (!process.argv.includes('--keep')) spawnSync('docker', ['rm', '-f', ANAME], { stdio: 'ignore' });
  }
}

/**
 * Spec 047 (kernel review M1): an image without a packing shape is a version without the authoring composition. The
 * launcher's actual behaviour on the non-production host is checked (the launcher is unchanged): the image declares no
 * Creator skills and no registry variable, an authoring instance whose environment carries a registry variable that any
 * supported version's image lets through is refused, and packing answers `sandbox-unavailable`. "No authoring offered"
 * itself is core's capability test.
 */
async function noAuthoringChecks(base: string, post: (path: string, body: unknown) => Promise<Response>, alaunch: (id: string, args: string[], extra?: Record<string, unknown>, env?: Record<string, string>) => ReturnType<typeof launch>, registryVar: string, imgEnv: string[]): Promise<void> {
  const creatorDecl = imgEnv.filter((l) => /^CREATOR_SKILLS(_DIR)?=/.test(l));
  check('REQ-PLG-005 无打包形状的镜像不声明 Creator skill，注册表变量清单（AUTHORING_ENV）为空', creatorDecl.length === 0 && registryVar === '', { creatorDecl, registryVar });
  const known = [...new Set(MATRIX.versions.flatMap((v) => (/AUTHORING_ENV=(\S*)/.exec(readFileSync(join(ROOT, v.image, 'Dockerfile'), 'utf8'))?.[1] ?? '').split(',').filter(Boolean)))].toSorted();
  const refused: { name: string; status: number; code?: string }[] = [];
  for (const [i, name] of known.entries()) {
    const r = await post('/instances', alaunch(`pa-check-${5 + i}`, [], {}, { [name]: 'http://127.0.0.1:18082/' }));
    refused.push({ name, status: r.status, code: ((await r.json().catch(() => ({}))) as { code?: string }).code });
  }
  check('REQ-PLG-005 执行环境带注册表变量的创作实例被拒（launch-invalid）', known.length > 0 && refused.every((r) => r.status === 400 && r.code === 'launch-invalid'), refused);
  const ws = `/data/ws/${T}/${S}/${M}/authoring`;
  const started = await startAndRead(base, alaunch('pa-check-1', [JSON.stringify({ workspace: ws, tenant: T })]) as never).catch((e: unknown) => ({ error: String(e) }));
  const pack = await post('/instances/pa-check-1/authoring-pack', { dir: 'drafts/good', limits: { files: 5000, bytes: 16 * 1024 * 1024 } });
  const packBody = (await pack.json().catch(() => ({}))) as { code?: string };
  check('REQ-PLG-005 无打包形状时创作实例的打包返回 sandbox-unavailable', !('error' in started) && pack.status === 503 && packBody.code === 'sandbox-unavailable', { started: 'error' in started ? started.error : 'ok', status: pack.status, packBody });
  await fetch(`${base}/instances/pa-check-1`, { method: 'DELETE', headers: auth });
}

let secretsDir = '';
try {
  secretsDir = secrets();
  await main();
} catch (error) {
  check('runtime-personal image check', false, String(error));
} finally {
  if (!process.argv.includes('--keep')) spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
}
try {
  await buildChecks(TMP);
} catch (error) {
  check('approved build image check', false, String(error));
}
try {
  await authoringChecks(TMP);
} catch (error) {
  check('authoring host image check', false, String(error));
}
try {
  await intakeChecks(secretsDir);
} catch (error) {
  check('intake host image check', false, String(error));
} finally {
  if (!process.argv.includes('--keep')) spawnSync('docker', ['rm', '-f', INAME], { stdio: 'ignore' });
  rmSync(join(TMP, 'secrets'), { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length }));
process.exit(failed.length === 0 ? 0 : 1);
