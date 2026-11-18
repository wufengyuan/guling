// `pnpm runtime-personal:image:check` (spec 039 T009, AC2 / AC3): builds the personal host image (`redteam` target,
// which is `personal` plus the probes), runs one host container in the compose form (6 capabilities, the generated
// seccomp profile, no-new-privileges, read-only root, private cgroup namespace, tmpfs) on real runsc, and checks:
//   NFR-SEC-008 宿主进程以非 root uid 运行且没有任何能力
//   NFR-SEC-008 宿主进程不能读写 runsc 状态、cgroup 与实例数据
//   REQ-SES-010 磁盘配额对 DSH_HOME、HOME 与工作区合计生效
//   NFR-SEC-008 沙箱根无 setuid 文件且不含宿主代码与密钥
//   REQ-SES-002 停止后无 runsc 状态与 cgroup 残留
//   NFR-SEC-008 宿主进程退出时启动器停止全部沙箱、卸载并以非零码退出 (exit code 70)
// Usage: node apps/runtime-host/image/check.ts [--no-build] [--keep]. Only `guling-p039-imgcheck*` resources are
// created and removed. Docker Hub may be unreachable: the build uses a copy of the Dockerfile without the `# syntax`
// directive (frontend selection only) in .tmp/.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { makePki } from '../test/relay-fixture.ts';

const ROOT = join(import.meta.dirname, '../../..');
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'packages/kernel-dsh/support-matrix.json'), 'utf8')) as { production: string }).production;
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
  const src = readFileSync(join(ROOT, `runtime/dsh-${VERSION}/Dockerfile`), 'utf8');
  mkdirSync(TMP, { recursive: true });
  const copy = join(TMP, 'Dockerfile');
  writeFileSync(copy, src.replace(/^# syntax=.*\n/, ''));
  execFileSync('docker', ['build', '-f', copy, '--target', 'redteam', '--build-arg', 'GVISOR_IMAGE=guling-plugin-runner:dev', '-t', IMAGE, ROOT], { stdio: 'inherit' });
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
  instanceId: id, kernelVersion: VERSION, tenantId: T, spaceId: S, memberId: M, purpose: id.endsWith('1') ? 'clinical' : 'research', quotaMiB,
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
  const base = run(secrets());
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

try {
  await main();
} catch (error) {
  check('runtime-personal image check', false, String(error));
} finally {
  if (!process.argv.includes('--keep')) spawnSync('docker', ['rm', '-f', NAME], { stdio: 'ignore' });
  rmSync(join(TMP, 'secrets'), { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ passed: results.length - failed.length, failed: failed.length }));
process.exit(failed.length === 0 ? 0 : 1);
