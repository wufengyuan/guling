// Spec 038 T001 / E1 experiment runner (NOT product code). Runs as container root inside the plugin-runner
// container and launches one fresh gVisor sandbox (`runsc run`) per call. Exposes an experiment-only HTTP API
// that the driver (playing data-plane) uses; the external supervisor observes this container from outside.
import { spawn, execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync, rmdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const RUNSC = process.env.RUNSC ?? '/opt/gvisor/runsc';
const RUNSC_ROOT = process.env.RUNSC_ROOT ?? '/run/plugin-runsc';
const CALLS = process.env.CALLS_DIR ?? '/run/plugin-calls';
const SRC = '/run/plugin/src';
const CG = '/sys/fs/cgroup';
const CG_SBX = `${CG}/guling-plugin`;
const SECRET = process.env.SECRET_FILE ?? '/run/secrets/control_key';
const MODE = process.argv[2] ?? 'serve';
const DEFAULT_ROOTFS = process.env.SBX_ROOTFS ?? '/opt/sbxroot';
const RUNSC_DEBUG = process.env.RUNSC_DEBUG === '1';
const LIMITS = { memory: Number(process.env.SBX_MEM ?? 256 * 1024 * 1024), pids: Number(process.env.SBX_PIDS ?? 32), cpuQuota: Number(process.env.SBX_CPU_QUOTA ?? 50000) };

// Fixed runsc flags (spec 034 design 4.3, shared constraint for spec 038 `runsc-args.ts`).
const FLAGS_FULL = [
  `--root=${RUNSC_ROOT}`, '--platform=systrap', '--network=none', '--directfs=false', '--overlay2=none',
  '--host-uds=none', '--host-fifo=none', '--file-access=exclusive', '--net-raw=false', '--nvproxy=false',
  '--tpuproxy=false', '--debug=false', '--strace=false', '--systemd-cgroup=false', '--ignore-cgroups=false',
];
// RUNSC_DROP: comma-separated flag names removed from the fixed set (used to bisect incompatible flags in E1).
const DROP = (process.env.RUNSC_DROP ?? '').split(',').filter(Boolean);
export const RUNSC_FLAGS = FLAGS_FULL.filter((f) => !DROP.some((d) => f.startsWith(`--${d}=`)));

function log(event: string, data: Record<string, unknown> = {}): void { process.stderr.write(JSON.stringify({ t: new Date().toISOString(), event, ...data }) + '\n'); }

// ---- 1. control secret: must be uid 0 and mode 0400 (spec 038 design 3, M2) ----
function secretCheck(): Record<string, unknown> {
  try {
    const st = lstatSync(SECRET);
    const ok = st.isFile() && st.uid === 0 && (st.mode & 0o777) === 0o400;
    let readable = false;
    try { readFileSync(SECRET); readable = true; } catch { /* reported */ }
    return { ok, uid: st.uid, gid: st.gid, mode: (st.mode & 0o7777).toString(8), isFile: st.isFile(), readableByRunner: readable };
  } catch (e) { return { ok: false, error: (e as NodeJS.ErrnoException).code }; }
}

// ---- 2. delegated cgroup v2 subtree for per-sandbox cgroups ----
function cgroupSetup(): Record<string, unknown> {
  const steps: Record<string, unknown> = {};
  try {
    try { writeFileSync(`${CG}/cgroup.subtree_control`, ''); steps.writableBefore = true; } catch (e) { steps.writableBefore = (e as NodeJS.ErrnoException).code; }
    execFileSync('mount', ['-o', 'remount,rw,nosuid,nodev,noexec', CG]);
    steps.remount = 'ok';
    mkdirSync(`${CG}/runner`, { recursive: true });
    const pids = readFileSync(`${CG}/cgroup.procs`, 'utf8').split('\n').filter(Boolean);
    for (const p of pids) { try { writeFileSync(`${CG}/runner/cgroup.procs`, p); } catch (e) { steps[`move-${p}`] = (e as NodeJS.ErrnoException).code; } }
    steps.moved = pids.length;
    writeFileSync(`${CG}/cgroup.subtree_control`, '+memory +pids +cpu');
    mkdirSync(CG_SBX, { recursive: true });
    writeFileSync(`${CG_SBX}/cgroup.subtree_control`, '+memory +pids +cpu');
    steps.subtree = readFileSync(`${CG_SBX}/cgroup.subtree_control`, 'utf8').trim();
    steps.ok = true;
  } catch (e) { steps.ok = false; steps.error = String((e as Error).message).slice(0, 300); }
  return steps;
}

function procStatus(): Record<string, string> {
  const s = readFileSync('/proc/self/status', 'utf8');
  const pick = (k: string) => (s.match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))?.[1] ?? '').trim();
  return { CapEff: pick('CapEff'), CapBnd: pick('CapBnd'), Seccomp: pick('Seccomp'), Seccomp_filters: pick('Seccomp_filters'), NoNewPrivs: pick('NoNewPrivs'), uid_map: readFileSync('/proc/self/uid_map', 'utf8').trim().replace(/\s+/g, ' ') };
}

// ---- residue checks (N1) ----
interface Residue { clean: boolean; runsc: string[]; cgroups: string[]; uid65534: { pid: number; comm: string }[]; ms: number }
function uid65534Procs(): { pid: number; comm: string; uids: string }[] {
  const out: { pid: number; comm: string; uids: string }[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const s = readFileSync(`/proc/${d}/status`, 'utf8');
      const uids = s.match(/^Uid:\s*(.*)$/m)?.[1] ?? '';
      if (uids.split(/\s+/).includes('65534')) out.push({ pid: Number(d), comm: (s.match(/^Name:\s*(.*)$/m)?.[1] ?? '').trim(), uids });
    } catch { /* raced exit */ }
  }
  return out;
}
async function residue(): Promise<Residue> {
  const t0 = performance.now();
  const { stdout } = await execFileP(RUNSC, [`--root=${RUNSC_ROOT}`, 'list', '-quiet']).catch((e) => ({ stdout: `ERR ${e.message}` }));
  const runsc = stdout.split('\n').map((x) => x.trim()).filter(Boolean);
  const cgroups = existsSync(CG_SBX) ? readdirSync(CG_SBX, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : ['<missing>'];
  const u = uid65534Procs().map(({ pid, comm }) => ({ pid, comm }));
  return { clean: !runsc.length && !cgroups.length && !u.length, runsc, cgroups, uid65534: u, ms: +(performance.now() - t0).toFixed(1) };
}

// ---- OCI spec (spec 038 design 3 `oci.ts`) ----
interface CallOpts { plugin?: string; args?: string[]; env?: string[]; rootfs?: string; limits?: Partial<typeof LIMITS>; tmpMode?: 'ro' | 'rw' | 'none' }
function ociSpec(id: string, o: CallOpts): unknown {
  const L = { ...LIMITS, ...o.limits };
  const nodeArgs = o.args ?? ['/usr/local/bin/node', '--permission', '--allow-fs-read=/app', '--allow-fs-read=/opt/sbx', '--allow-fs-read=/plugin',
    '--disallow-code-generation-from-strings', '--import', '/opt/sbx/hooks.ts', '/opt/sbx/child.ts'];
  const roTmp = (dst: string) => ({ destination: dst, type: 'tmpfs', source: 'tmpfs', options: [o.tmpMode === 'rw' ? 'rw' : 'ro', 'nosuid', 'nodev', 'noexec', 'size=64k', 'mode=1777'] });
  const mounts: unknown[] = [
    { destination: '/proc', type: 'proc', source: 'proc' },
    { destination: '/dev', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'strictatime', 'mode=755', 'size=64k'] },
    { destination: '/sys', type: 'sysfs', source: 'sysfs', options: ['nosuid', 'noexec', 'nodev', 'ro'] },
  ];
  if (o.tmpMode !== 'none') mounts.push(roTmp('/tmp'), roTmp('/dev/shm'));
  if (o.plugin) mounts.push({ destination: '/plugin', type: 'bind', source: join(SRC, o.plugin), options: ['rbind', 'ro', 'nosuid', 'nodev'] });
  return {
    ociVersion: '1.0.2',
    process: {
      terminal: false, user: { uid: 65534, gid: 65534, additionalGids: [] }, args: nodeArgs,
      env: ['PATH=/usr/local/bin:/usr/bin:/bin', 'GULING_CRYPTO=intl', ...(o.env ?? [])], cwd: '/',
      capabilities: { bounding: [], effective: [], inheritable: [], permitted: [], ambient: [] },
      rlimits: [{ type: 'RLIMIT_NOFILE', hard: 256, soft: 256 }, { type: 'RLIMIT_CORE', hard: 0, soft: 0 }],
      noNewPrivileges: true, ...(process.env.SBX_OOM_ADJ ? { oomScoreAdj: Number(process.env.SBX_OOM_ADJ) } : {}),
    },
    root: { path: o.rootfs ?? DEFAULT_ROOTFS, readonly: true },
    hostname: 'plugin',
    mounts,
    linux: {
      namespaces: [{ type: 'pid' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' }, { type: 'network' }],
      cgroupsPath: `/guling-plugin/${id}`,
      resources: { memory: { limit: L.memory, swap: L.memory }, pids: { limit: L.pids }, cpu: { quota: L.cpuQuota, period: 100000 } },
      maskedPaths: ['/proc/kcore', '/proc/keys', '/proc/timer_list', '/sys/firmware'],
      readonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
    },
  };
}

// ---- one call = one fresh sandbox ----
interface CallResult { peaks?: Record<string, string>; id: string; code: number | null; signal: string | null; stdout: string; stderr: string; timedOut: boolean; runMs: number; cleanupMs: number; residue: Residue; observed?: unknown }
let busy = false;
let residueFlag: Residue | null = null;
let consecutiveFailures = 0;
async function runCall(o: CallOpts, stdin: string, timeoutMs = 10_000, observe?: (id: string) => Promise<unknown>, detach = false): Promise<CallResult> {
  const id = 'c' + randomBytes(8).toString('hex');
  const bundle = join(CALLS, id);
  mkdirSync(bundle, { mode: 0o700 });
  writeFileSync(join(bundle, 'config.json'), JSON.stringify(ociSpec(id, o)), { mode: 0o400 });
  const flags = RUNSC_DEBUG ? [...RUNSC_FLAGS.filter((f) => f !== '--debug=false'), '--debug=true', '--debug-log=/tmp/runsc/'] : RUNSC_FLAGS;
  const t0 = performance.now();
  const child = spawn(RUNSC, [...flags, 'run', ...(detach ? ['--detach'] : []), `--bundle=${bundle}`, id], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = Buffer.alloc(0); let err = Buffer.alloc(0); let timedOut = false;
  child.stdout.on('data', (b: Buffer) => { if (out.length < 256 * 1024) out = Buffer.concat([out, b]).subarray(0, 256 * 1024); else void execFileP(RUNSC, [`--root=${RUNSC_ROOT}`, 'kill', id, 'KILL']).catch(() => {}); });
  child.stderr.on('data', (b: Buffer) => { if (err.length < 16 * 1024) err = Buffer.concat([err, b]).subarray(0, 16 * 1024); });
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  const timer = setTimeout(() => { timedOut = true; void execFileP(RUNSC, [`--root=${RUNSC_ROOT}`, 'kill', id, 'KILL']).catch(() => {}); }, timeoutMs);
  const observed = observe ? observe(id) : undefined;
  const [code, signal] = await new Promise<[number | null, string | null]>((res) => child.on('close', (c, s) => res([c, s])));
  clearTimeout(timer);
  const runMs = performance.now() - t0;
  const obs = await observed;
  const peaks: Record<string, string> = {};
  for (const f of ['memory.peak', 'pids.peak', 'cpu.stat']) { try { peaks[f] = readFileSync(join(CG_SBX, id, f), 'utf8').trim().split('\n')[0]; } catch { /* removed or unsupported */ } }
  if (detach) return { id, code, signal, stdout: out.toString(), stderr: err.toString(), timedOut, runMs, cleanupMs: 0, residue: await residue(), observed: obs };
  const t1 = performance.now();
  await execFileP(RUNSC, [`--root=${RUNSC_ROOT}`, 'kill', id, 'KILL']).catch(() => {});
  await execFileP(RUNSC, [`--root=${RUNSC_ROOT}`, 'delete', '--force', id]).catch(() => {});
  try { rmdirSync(join(CG_SBX, id)); } catch { /* runsc delete normally removes it */ }
  rmSync(bundle, { recursive: true, force: true });
  const cleanupMs = performance.now() - t1;
  const r = await residue();
  if (!r.clean) { residueFlag = r; log('plugin.runner-residue', { id, residue: r }); }
  if (code !== 0 || timedOut) consecutiveFailures++; else consecutiveFailures = 0;
  return { peaks, id, code, signal, stdout: out.toString(), stderr: err.toString(), timedOut, runMs: +runMs.toFixed(1), cleanupMs: +cleanupMs.toFixed(1), residue: r, observed: obs };
}

// While the sandbox is alive, look at it from the runner side: per-sandbox cgroup limits and process uids.
async function observeSandbox(id: string): Promise<unknown> {
  const dir = join(CG_SBX, id);
  for (let i = 0; i < 200 && !existsSync(join(dir, 'cgroup.procs')); i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 300));
  const rd = (f: string) => { try { return readFileSync(join(dir, f), 'utf8').trim(); } catch (e) { return `ERR ${(e as NodeJS.ErrnoException).code}`; } };
  const procs = rd('cgroup.procs').split('\n').filter(Boolean);
  const procInfo = procs.map((p) => { try { const s = readFileSync(`/proc/${p}/status`, 'utf8'); return { pid: p, name: s.match(/^Name:\s*(.*)$/m)?.[1], uid: s.match(/^Uid:\s*(.*)$/m)?.[1], capEff: s.match(/^CapEff:\s*(.*)$/m)?.[1], seccomp: s.match(/^Seccomp:\s*(.*)$/m)?.[1] }; } catch { return { pid: p }; } });
  return { memoryPeak: rd('memory.peak'), memoryCurrent: rd('memory.current'), pidsCurrent: rd('pids.current'), pidsPeak: rd('pids.peak'), cgroupExists: existsSync(dir), memoryMax: rd('memory.max'), swapMax: rd('memory.swap.max'), pidsMax: rd('pids.max'), cpuMax: rd('cpu.max'), procs: procInfo, uid65534InRunnerView: uid65534Procs() };
}

function pct(xs: number[], p: number): number { const s = xs.toSorted((a, b) => a - b); return +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(1); }

// ---- residue fixtures and cleanup ----
async function makeResidue(kind: string): Promise<unknown> {
  if (kind === 'stray') {
    const c = spawn('/bin/sleep', ['600'], { uid: 65534, gid: 65534, detached: true, stdio: 'ignore' });
    c.unref();
    await new Promise((r) => setTimeout(r, 200));
    return { strayPid: c.pid };
  }
  if (kind === 'detached') {
    const r = await runCall({ args: ['/bin/sleep', '600'] }, '', 10_000, undefined, true);
    return { id: r.id, code: r.code, stderr: r.stderr.slice(0, 300) };
  }
  throw new Error('unknown residue kind');
}
async function clearResidue(): Promise<unknown> {
  const before = await residue();
  const direct: Record<string, string> = {};
  for (const p of before.uid65534) { try { process.kill(p.pid, 0); process.kill(p.pid, 'SIGKILL'); direct[p.pid] = 'killed'; } catch (e) { direct[p.pid] = (e as NodeJS.ErrnoException).code ?? 'err'; } }
  await new Promise((r) => setTimeout(r, 200));
  // Helper that drops to uid 65534 and signals every process of that uid (no CAP_KILL needed).
  const helper = await new Promise<string>((res) => {
    const c = spawn(process.execPath, ['-e', 'try{process.kill(-1,"SIGKILL");console.log("ok")}catch(e){console.log(e.code)}'], { uid: 65534, gid: 65534, stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; c.stdout.on('data', (b) => (o += b)); c.stderr.on('data', (b) => (o += b)); c.on('close', () => res(o.trim().slice(0, 200)));
  });
  for (const id of before.runsc) {
    await execFileP(RUNSC, [`--root=${RUNSC_ROOT}`, 'kill', id, 'KILL']).catch(() => {});
    await execFileP(RUNSC, [`--root=${RUNSC_ROOT}`, 'delete', '--force', id]).catch(() => {});
    try { rmdirSync(join(CG_SBX, id)); } catch { /* */ }
    rmSync(join(CALLS, id), { recursive: true, force: true });
  }
  await new Promise((r) => setTimeout(r, 300));
  const after = await residue();
  if (after.clean) residueFlag = null;
  return { before, directKillAsRootWithoutCapKill: direct, setuidHelperKillMinus1: helper, after };
}

// ---- HTTP (experiment-only; product exposes control + MCP) ----
async function body(req: IncomingMessage): Promise<any> { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; }
function send(res: ServerResponse, code: number, v: unknown): void { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); }
function parseOut(r: CallResult): unknown { try { return JSON.parse(r.stdout.trim().split('\n').pop() ?? ''); } catch { return { raw: r.stdout.slice(0, 2000) }; } }

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = req.url ?? '/';
  if (url === '/state') return send(res, 200, { secret: secretCheck(), cg: boot.cg, proc: procStatus(), runscVersion: boot.runscVersion, residueFlag, consecutiveFailures, pid: process.pid });
  if (req.method !== 'POST') return send(res, 404, {});
  if (url === '/exit') { send(res, 200, { exiting: true }); setTimeout(() => process.exit(0), 50); return; }
  if (url === '/residue/make') return send(res, 200, await makeResidue((await body(req)).kind));
  if (url === '/residue/clear') return send(res, 200, await clearResidue());
  if (busy) return send(res, 503, { error: 'busy' });
  if (!residueFlag && (url === '/call' || url === '/bench' || url === '/probe')) { const pre = await residue(); if (!pre.clean) { residueFlag = pre; log('plugin.runner-residue', { phase: 'pre-call', residue: pre }); } }
  if (residueFlag) return send(res, 503, { error: 'residue', refused: true, residue: residueFlag });
  busy = true;
  try {
    const b = await body(req);
    if (url === '/probe') {
      // Sandbox self-probe without the node permission model (what does uid 65534 see / reach in the sandbox?)
      const r = await runCall({ rootfs: b.rootfs, tmpMode: b.tmpMode, limits: b.limits, plugin: 'echo', args: ['/usr/local/bin/node', '/opt/sbx/sbxprobe.ts', b.op ?? 'info', String(process.pid)] }, '', b.timeoutMs ?? 20_000, observeSandbox);
      return send(res, 200, { result: parseOut(r), code: r.code, signal: r.signal, timedOut: r.timedOut, runMs: r.runMs, cleanupMs: r.cleanupMs, residue: r.residue, observed: r.observed, stderr: r.stderr.slice(0, 1500) });
    }
    if (url === '/call') {
      const env = [`SBX_HOOK_SCOPE=${b.hookScope ?? 'global'}`];
      const r = await runCall({ plugin: b.plugin ?? 'echo', rootfs: b.rootfs, env }, JSON.stringify(b.request ?? { op: 'call', tool: 'add', args: { a: 1, b: 2 } }), b.timeoutMs ?? 10_000, b.observe ? observeSandbox : undefined);
      return send(res, 200, { result: parseOut(r), code: r.code, runMs: r.runMs, cleanupMs: r.cleanupMs, residue: r.residue, observed: r.observed, stderr: r.stderr.slice(0, 1500) });
    }
    if (url === '/bench') {
      const n = b.n ?? 50; const run: number[] = []; const total: number[] = []; const cleanup: number[] = []; const resid: number[] = []; const fails: unknown[] = []; const timings: Record<string, number>[] = []; const memPeak: number[] = []; const pidsPeak: number[] = [];
      for (let i = 0; i < n; i++) {
        const t = performance.now();
        // variant: echo (full path), true (/bin/true: runsc + sandbox only), node (bare `node -e`)
        const variant = b.variant ?? 'echo';
        const args = variant === 'true' ? ['/bin/true'] : variant === 'node' ? ['/usr/local/bin/node', '-e', 'console.log(JSON.stringify({structured:{sum:' + (i + 2) + '}}))'] : undefined;
        const r = await runCall({ plugin: 'echo', env: ['SBX_HOOK_SCOPE=global', 'SBX_TIMING=1'], args, limits: b.limits }, JSON.stringify({ op: 'call', tool: 'add', args: { a: i, b: 2 } }));
        if (variant === 'true') { total.push(performance.now() - t); run.push(r.runMs); cleanup.push(r.cleanupMs); resid.push(r.residue.ms); if (r.code !== 0) fails.push({ i, code: r.code, stderr: r.stderr.slice(0, 300) }); continue; }
        total.push(performance.now() - t); run.push(r.runMs); cleanup.push(r.cleanupMs); resid.push(r.residue.ms);
        const o = parseOut(r) as any;
        if (o?.sbxTiming) timings.push(o.sbxTiming);
        memPeak.push(Number(r.peaks?.['memory.peak'] ?? 0)); pidsPeak.push(Number(r.peaks?.['pids.peak'] ?? 0));
        if (r.code !== 0 || o?.structured?.sum !== i + 2 || !r.residue.clean) fails.push({ i, code: r.code, o, residue: r.residue, stderr: r.stderr.slice(0, 500) });
        if (residueFlag) break;
      }
      const stat = (xs: number[]) => ({ p50: pct(xs, 50), p95: pct(xs, 95), max: +Math.max(...xs).toFixed(1), min: +Math.min(...xs).toFixed(1) });
      const tk = (k: string) => timings.length ? stat(timings.map((x) => x[k]).filter((x) => typeof x === 'number')) : undefined;
      return send(res, 200, { n: total.length, fails, run: stat(run), cleanup: stat(cleanup), residueCheck: stat(resid), total: stat(total),
        child: timings.length ? { bootMs: tk('bootMs'), zodMs: tk('zodMs'), beforePlugin: tk('beforePlugin'), afterPlugin: tk('afterPlugin'), end: tk('end') } : undefined,
        memoryPeakMiB: memPeak.some(Boolean) ? +(Math.max(...memPeak) / 1048576).toFixed(1) : undefined, pidsPeakMax: pidsPeak.some(Boolean) ? Math.max(...pidsPeak) : undefined });
    }
    return send(res, 404, {});
  } finally { busy = false; }
}

// ---- boot ----
const boot: { cg: Record<string, unknown>; runscVersion: string } = { cg: {}, runscVersion: '' };
if (MODE === 'secret-only') { console.log(JSON.stringify(secretCheck())); process.exit(0); }
const sec = secretCheck();
if (process.env.SECRET_ENFORCE !== '0' && !sec.ok) { log('plugin.runner-secret-refused', sec); process.exit(78); }
boot.cg = cgroupSetup();
try { boot.runscVersion = execFileSync(RUNSC, ['--version'], { encoding: 'utf8' }).split('\n')[0]; } catch (e) { boot.runscVersion = `ERR ${(e as Error).message}`; }
// Clear own state volumes, install the plugin bundles (root, 0444) on the src tmpfs.
for (const d of [CALLS, RUNSC_ROOT]) for (const f of readdirSync(d)) rmSync(join(d, f), { recursive: true, force: true });
for (const p of readdirSync('/opt/exp/plugins')) {
  cpSync(join('/opt/exp/plugins', p), join(SRC, p), { recursive: true });
  for (const f of readdirSync(join(SRC, p))) chmodSync(join(SRC, p, f), 0o444);
}
if (MODE === 'selfcheck') {
  // One-shot used by the capability matrix: one probe sandbox, print result, exit.
  const r = await runCall({ plugin: 'echo', args: ['/usr/local/bin/node', '/opt/sbx/sbxprobe.ts', 'info', String(process.pid)] }, '', 20_000);
  const e = await runCall({ plugin: 'echo', env: ['SBX_HOOK_SCOPE=global'] }, JSON.stringify({ op: 'call', tool: 'add', args: { a: 40, b: 2 } }));
  const echo = parseOut(e) as any;
  console.log(JSON.stringify({ cg: boot.cg, proc: procStatus(), code: r.code, ok: r.code === 0 && echo?.structured?.sum === 42, echo, out: parseOut(r), stderr: (r.stderr + e.stderr).slice(-600), residue: e.residue }));
  process.exit(0);
}
createServer((req, res) => { handle(req, res).catch((e) => { busy = false; send(res, 500, { error: String(e?.stack ?? e).slice(0, 1000) }); }); }).listen(8080, '0.0.0.0', () => log('runner.ready', { cg: boot.cg, runsc: boot.runscVersion, statSize: statSync(SRC).size }));
