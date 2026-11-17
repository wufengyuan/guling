// PX gates prototype runtime host (NOT product). Runs as root inside the `guling-px` host container (4 capabilities,
// spec 038 seccomp, read-only root, private cgroup ns) and keeps one long-lived gVisor sandbox per instance
// (`runsc --network=none --host-uds=open run`). ACP goes over the sandbox's stdio; the experiment driver on the Mac
// reaches it through a TCP bridge (:7701). Upstreams are reached only through per-instance relays (relay.ts).
// Control API on :7700 (experiment only).
import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type Server } from 'node:net';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { dpAllow, MODEL_ALLOW, PKG_ALLOW, startRelay, type AllowRule } from './relay.ts';
import { newHostKey } from './stamp.ts';
const du = (x: string) => { try { return Number(execFileSync('du', ['-sk', x], { encoding: 'utf8' }).split('\t')[0]); } catch { return -1; } };
const bind = (src: string, dst: string, ro = false) => ({ destination: dst, type: 'bind', source: src, options: ['rbind', ro ? 'ro' : 'rw', 'nosuid', 'nodev'] });

const execFileP = promisify(execFile);
const RUNSC = '/usr/local/bin/runsc';
const STATE = '/run/px/runsc';
const DATA = '/var/lib/px';
const CG = '/sys/fs/cgroup';
const CG_PARENT = 'guling-px';
const ROOTFS = '/opt/sbxroot';
const SBX_UID = 65534;
const HOST_ID = process.env.HOST_ID ?? 'px-host-1';
const TENANT = process.env.TENANT ?? 't1';
const key = newHostKey(HOST_ID, TENANT);

function log(event: string, data: Record<string, unknown> = {}): void { process.stderr.write(JSON.stringify({ t: new Date().toISOString(), event, ...data }) + '\n'); }

function globalFlags(o: { hostUds?: 'open' | 'none'; strace?: string }): string[] {
  const f = [`--root=${STATE}`, '--platform=systrap', '--network=none', '--directfs=false', '--overlay2=none', `--host-uds=${o.hostUds ?? 'open'}`, '--host-fifo=none', '--file-access=exclusive', '--net-raw=false', '--nvproxy=false', '--tpuproxy=false', '--systemd-cgroup=false', '--ignore-cgroups=false'];
  if (o.strace) f.push('--debug=true', '--strace=true', `--debug-log=${o.strace}/`);
  else f.push('--debug=false', '--strace=false');
  return f;
}

// ---- cgroup delegation (as the spec 038 runner, supervised mode on Docker Desktop) ----
function cgroupSetup(): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  try {
    execFileSync('mount', ['-o', 'remount,rw,nosuid,nodev,noexec', CG]);
    mkdirSync(`${CG}/host`, { recursive: true });
    for (const p of readFileSync(`${CG}/cgroup.procs`, 'utf8').split('\n').filter(Boolean)) { try { writeFileSync(`${CG}/host/cgroup.procs`, p); } catch { /* raced */ } }
    writeFileSync(`${CG}/cgroup.subtree_control`, '+memory +pids +cpu');
    mkdirSync(`${CG}/${CG_PARENT}`, { recursive: true });
    writeFileSync(`${CG}/${CG_PARENT}/cgroup.subtree_control`, '+memory +pids +cpu');
    s.ok = true;
    s.rootMemoryMax = readFileSync(`${CG}/memory.max`, 'utf8').trim();
  } catch (e) { s.ok = false; s.error = String((e as Error).message).slice(0, 300); }
  return s;
}

// ---- instances ----
interface Mount { src: string; dst: string; ro?: boolean }
interface InstanceSpec {
  id: string;
  modelKey?: string;
  upstreams?: Partial<Record<'model' | 'dp' | 'pkg', string>>;
  args?: string[]; // default: node /opt/px/init.mjs
  env?: Record<string, string>;
  patches?: string[];
  mounts?: Mount[];
  memoryMiB?: number; pids?: number; cpus?: number;
  diskMiB?: number; // per-instance tmpfs quota for DSH_HOME + workspace (experiment form)
  hostUds?: 'open' | 'none';
  strace?: boolean;
  keepDirs?: boolean; // reuse existing instance dirs (restart / resume)
  resetDshHome?: boolean; // with keepDirs: delete and recreate DSH_HOME and HOME, keep the workspace
  precreate?: string[]; // extra dirs under data/ (mount points for nested read-only mounts)
  prewrite?: Record<string, string>; // files under data/ (mount points for file mounts)
  timeoutMs?: number; // one-shot only
  stdin?: string; // one-shot only
}
interface Instance { spec: InstanceSpec; child: ChildProcess; dir: string; relays: Server[]; t0: number; exited?: { code: number | null; signal: string | null; at: number }; stderr: string; attached: boolean; conn: { count: number; max: number }; relayLog: Record<string, unknown>[] }
const instances = new Map<string, Instance>();
const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

function instDirs(id: string) {
  const dir = join(DATA, 'inst', id);
  const data = join(dir, 'data');
  return { dir, data, dshHome: join(data, 'dsh-home'), home: join(data, 'home'), ws: join(data, 'ws'), up: join(dir, 'up'), cfg: join(dir, 'cfg'), bundle: join(dir, 'bundle'), debug: join(dir, 'runsc-debug') };
}

function prepareDirs(spec: InstanceSpec) {
  const d = instDirs(spec.id);
  if (!spec.keepDirs) removeInstanceDirs(spec.id);
  mkdirSync(d.data, { recursive: true });
  if (!spec.keepDirs) {
    if (spec.diskMiB) execFileSync('mount', ['-t', 'tmpfs', '-o', `size=${spec.diskMiB}m,mode=0777,nosuid,nodev`, 'tmpfs', d.data]);
    else chmodSync(d.data, 0o777);
  }
  if (spec.keepDirs && spec.resetDshHome) for (const n of ['dsh-home', 'home']) asSbx('safe-rm', join(d.data, n)); // rebuild DSH_HOME, keep workspace
  asSbx('mkdirs', d.data, ['dsh-home', 'home', 'ws', ...(spec.precreate ?? [])].join(','));
  for (const [rel, content] of Object.entries(spec.prewrite ?? {})) asSbx('write', join(d.data, rel), content);
  for (const p of [d.up, d.cfg, d.bundle, d.debug]) mkdirSync(p, { recursive: true });
  rmSync(d.cfg, { recursive: true, force: true }); mkdirSync(d.cfg);
  (spec.patches ?? []).forEach((p, i) => writeFileSync(join(d.cfg, `patch-${i}.yml`), p, { mode: 0o444 }));
  return d;
}

/** Run fsops.ts as the sandbox uid (SETUID/SETGID are among the 4 capabilities). */
function asSbx(op: string, path: string, arg?: string): any {
  const out = execFileSync(process.execPath, ['/opt/pxhost/fsops.ts', op, path, ...(arg === undefined ? [] : [arg])], { uid: SBX_UID, gid: SBX_UID, encoding: 'utf8', env: { ...process.env, PX_DIR_MODE: process.env.PX_DIR_MODE ?? '448' } });
  return JSON.parse(out || '{}');
}

function removeInstanceDirs(id: string): void {
  const d = instDirs(id);
  if (!existsSync(d.dir)) return;
  if (existsSync(d.data)) {
    for (const n of readdirSync(d.data)) asSbx('safe-rm', join(d.data, n));
    try { execFileSync('umount', [d.data], { stdio: 'ignore' }); } catch { /* not a mount */ }
  }
  rmSync(d.dir, { recursive: true, force: true });
}

function ociSpec(spec: InstanceSpec, d: ReturnType<typeof instDirs>): unknown {
  const mem = (spec.memoryMiB ?? 768) * 1024 * 1024;
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/u', DSH_HOME: '/dsh-home', DSH_AGENTS_HOME: '/home/u/.agents-home', DSH_TELEMETRY_DISABLED: '1',
    XDG_CONFIG_HOME: '/home/u/.config', XDG_CACHE_HOME: '/home/u/.cache', XDG_DATA_HOME: '/home/u/.local/share', XDG_STATE_HOME: '/home/u/.local/state',
    npm_config_store_dir: '/home/u/.pnpm-store', npm_config_cache: '/home/u/.npm', PNPM_HOME: '/home/u/.pnpm-home',
    PX_PATCH_DIR: '/run/guling', GULING_MODEL_KEY: spec.modelKey ?? 'none', ...spec.env,
  };
  return {
    ociVersion: '1.0.2',
    process: {
      terminal: false, user: { uid: SBX_UID, gid: SBX_UID, additionalGids: [] },
      args: spec.args ?? ['/usr/local/bin/node', '/opt/px/init.mjs'],
      env: Object.entries(env).map(([k, v]) => `${k}=${v}`), cwd: '/launch',
      capabilities: { bounding: [], effective: [], inheritable: [], permitted: [], ambient: [] },
      rlimits: [{ type: 'RLIMIT_NOFILE', hard: 4096, soft: 4096 }, { type: 'RLIMIT_CORE', hard: 0, soft: 0 }],
      noNewPrivileges: true,
    },
    root: { path: ROOTFS, readonly: true },
    hostname: 'inst',
    mounts: [
      { destination: '/proc', type: 'proc', source: 'proc' },
      { destination: '/dev', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'strictatime', 'mode=755', 'size=64k'] },
      { destination: '/sys', type: 'sysfs', source: 'sysfs', options: ['nosuid', 'noexec', 'nodev', 'ro'] },
      { destination: '/tmp', type: 'tmpfs', source: 'tmpfs', options: ['rw', 'nosuid', 'nodev', 'size=256m', 'mode=1777'] },
      { destination: '/dev/shm', type: 'tmpfs', source: 'tmpfs', options: ['rw', 'nosuid', 'nodev', 'noexec', 'size=16m', 'mode=1777'] },
      bind(d.dshHome, '/dsh-home'), bind(d.home, '/home/u'), bind(d.ws, '/ws'), bind(d.up, '/run/up'), bind(d.cfg, '/run/guling', true),
      bind('/opt/pxsbx', '/opt/px', true),
      ...(spec.mounts ?? []).map((m) => bind(m.src, m.dst, m.ro !== false)),
    ],
    linux: {
      namespaces: [{ type: 'pid' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' }, { type: 'network' }],
      cgroupsPath: `/${CG_PARENT}/${spec.id}`,
      resources: { memory: { limit: mem, swap: mem }, pids: { limit: spec.pids ?? 512 }, cpu: { quota: Math.round((spec.cpus ?? 2) * 100000), period: 100000 } },
      maskedPaths: ['/proc/kcore', '/proc/keys', '/proc/timer_list', '/sys/firmware'],
      readonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
    },
  };
}

function startRelays(spec: InstanceSpec, d: ReturnType<typeof instDirs>, conn: { count: number; max: number }, relayLog: Record<string, unknown>[]): Server[] {
  const out: Server[] = [];
  const allow: Record<string, AllowRule[]> = { model: MODEL_ALLOW, dp: dpAllow(spec.id), pkg: PKG_ALLOW };
  for (const [name, upstream] of Object.entries(spec.upstreams ?? {})) {
    if (!upstream) continue;
    const credHeader = name === 'model' ? 'authorization' : name === 'dp' ? 'x-guling-session' : 'none';
    out.push(startRelay({ name, socketPath: join(d.up, `${name}.sock`), upstream, inst: spec.id, key, allow: allow[name]!, credHeader, connLimit: conn, log: (e) => { relayLog.push({ t: Date.now(), ...e }); if (relayLog.length > 5000) relayLog.shift(); } }));
  }
  return out;
}

function startInstance(spec: InstanceSpec): Instance {
  if (!ID.test(spec.id)) throw new Error('bad id');
  if (instances.has(spec.id)) throw new Error('exists');
  const d = prepareDirs(spec);
  writeFileSync(join(d.bundle, 'config.json'), JSON.stringify(ociSpec(spec, d)), { mode: 0o400 });
  const conn = { count: 0, max: Number(process.env.CONN_MAX ?? 16) };
  const relayLog: Record<string, unknown>[] = [];
  const relays = startRelays(spec, d, conn, relayLog);
  if (spec.strace) { rmSync(d.debug, { recursive: true, force: true }); mkdirSync(d.debug); }
  const t0 = performance.now();
  const child = spawn(RUNSC, [...globalFlags({ hostUds: spec.hostUds, strace: spec.strace ? d.debug : undefined }), 'run', `--bundle=${d.bundle}`, spec.id], { stdio: ['pipe', 'pipe', 'pipe'] });
  const inst: Instance = { spec, child, dir: d.dir, relays, t0, stderr: '', attached: false, conn, relayLog };
  child.stderr!.on('data', (b: Buffer) => { inst.stderr = (inst.stderr + b.toString()).slice(-64 * 1024); });
  child.on('close', (code, signal) => { inst.exited = { code, signal, at: performance.now() }; });
  child.stdin!.on('error', () => {});
  instances.set(spec.id, inst);
  return inst;
}

async function stopInstance(id: string): Promise<Record<string, unknown>> {
  const inst = instances.get(id);
  const t0 = performance.now();
  await execFileP(RUNSC, [...globalFlags({}), 'kill', id, 'KILL']).catch(() => {});
  await execFileP(RUNSC, [...globalFlags({}), 'delete', '--force', id]).catch(() => {});
  try { rmdirSync(join(CG, CG_PARENT, id)); } catch { /* removed by runsc */ }
  if (inst) {
    for (const r of inst.relays) r.close();
    if (!inst.exited) await new Promise((r) => setTimeout(r, 200));
    instances.delete(id);
  }
  return { stopMs: +(performance.now() - t0).toFixed(1), residue: await residue() };
}

async function residue(): Promise<Record<string, unknown>> {
  const { stdout } = await execFileP(RUNSC, [`--root=${STATE}`, 'list', '-quiet']).catch((e) => ({ stdout: `ERR ${e.message}` }));
  const runsc = stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  const cg = existsSync(join(CG, CG_PARENT)) ? readdirSync(join(CG, CG_PARENT), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
  return { runsc, cgroups: cg, live: [...instances.keys()] };
}

function stats(id: string): Record<string, unknown> {
  const dir = join(CG, CG_PARENT, id);
  const rd = (f: string) => { try { return readFileSync(join(dir, f), 'utf8').trim(); } catch (e) { return `ERR ${(e as NodeJS.ErrnoException).code}`; } };
  const ms = Object.fromEntries(rd('memory.stat').split('\n').map((l) => l.split(' ')).filter((x) => ['anon', 'file', 'shmem', 'kernel', 'sock'].includes(x[0]!)).map(([k, v]) => [k, Math.round(Number(v) / 1048576)]));
  const procs = rd('cgroup.procs').split('\n').filter(Boolean).map((p) => { try { const s = readFileSync(`/proc/${p}/status`, 'utf8'); return { pid: p, name: s.match(/^Name:\s*(.*)$/m)?.[1], cmd: (() => { try { return readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').filter(Boolean).find((x) => /^(gofer|boot|sandbox)$/.test(x)) ?? ''; } catch { return ''; } })(), rssKiB: Number(s.match(/^VmRSS:\s*(\d+)/m)?.[1] ?? 0), uid: s.match(/^Uid:\s*(.*)$/m)?.[1]?.split(/\s+/)[0], capEff: s.match(/^CapEff:\s*(.*)$/m)?.[1], seccomp: s.match(/^Seccomp:\s*(.*)$/m)?.[1] }; } catch { return { pid: p }; } });
  return { memoryCurrentMiB: Math.round(Number(rd('memory.current')) / 1048576), memoryPeakMiB: Math.round(Number(rd('memory.peak')) / 1048576), memoryStatMiB: ms, memoryMax: rd('memory.max'), swapMax: rd('memory.swap.max'), pidsCurrent: rd('pids.current'), pidsMax: rd('pids.max'), cpuMax: rd('cpu.max'), cpuUsageUsec: Number(rd('cpu.stat').match(/usage_usec (\d+)/)?.[1] ?? 0), procs };
}

// One-shot sandbox (preparation sandbox, probes): run to completion, collect output.
async function runOnce(spec: InstanceSpec): Promise<Record<string, unknown>> {
  const inst = startInstance(spec);
  let out = Buffer.alloc(0);
  inst.child.stdout!.on('data', (b: Buffer) => { if (out.length < 4 * 1024 * 1024) out = Buffer.concat([out, b]); });
  inst.child.stdin!.end(spec.stdin ?? '');
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void execFileP(RUNSC, [...globalFlags({}), 'kill', spec.id, 'KILL']).catch(() => {}); }, spec.timeoutMs ?? 120_000);
  const peak = { mem: 0 };
  const poll = setInterval(() => { try { peak.mem = Math.max(peak.mem, Number(readFileSync(join(CG, CG_PARENT, spec.id, 'memory.peak'), 'utf8'))); } catch { /* */ } }, 200);
  await new Promise<void>((r) => (inst.exited ? r() : inst.child.on('close', () => r())));
  clearTimeout(timer); clearInterval(poll);
  const runMs = +(performance.now() - inst.t0).toFixed(1);
  const relayLog = inst.relayLog;
  const stop = await stopInstance(spec.id);
  return { code: inst.exited?.code, signal: inst.exited?.signal, timedOut, runMs, memoryPeakMiB: Math.round(peak.mem / 1048576), stdout: out.toString('utf8'), stderr: inst.stderr.slice(-8000), relayLog, ...stop };
}

// ---- HTTP control API ----
async function body(req: IncomingMessage): Promise<any> { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; }
function send(res: ServerResponse, code: number, v: unknown): void { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); }

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  if (req.method === 'GET' && p === '/state') {
    const s = readFileSync('/proc/self/status', 'utf8');
    const pick = (k: string) => (s.match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))?.[1] ?? '').trim();
    return send(res, 200, { hostId: HOST_ID, tenant: TENANT, publicKeyPem: key.publicKeyPem, cg: boot.cg, runsc: boot.runsc, proc: { CapEff: pick('CapEff'), Seccomp: pick('Seccomp'), NoNewPrivs: pick('NoNewPrivs') }, residue: await residue(), containerMemoryCurrentMiB: Math.round(Number(readFileSync(`${CG}/memory.current`, 'utf8')) / 1048576) });
  }
  if (req.method === 'POST' && p === '/bench') {
    // Relay overhead: N sequential GETs to the upstream, either direct from the host container or through a relay socket.
    const b = await body(req);
    const http = await import('node:http');
    const u = new URL(String(b.url));
    const times: number[] = [];
    for (let i = 0; i < (b.n ?? 50); i++) {
      const t = performance.now();
      await new Promise<void>((resolve, reject) => {
        const r = http.request({ ...(b.socketPath ? { socketPath: String(b.socketPath) } : { host: u.hostname, port: u.port }), method: 'GET', path: u.pathname, headers: { host: u.host, authorization: `Bearer ${b.cred}` }, agent: false }, (resp) => { resp.resume(); resp.on('end', () => resolve()); });
        r.on('error', reject); r.end();
      });
      times.push(performance.now() - t);
    }
    return send(res, 200, { times });
  }
  const m = /^\/instances\/([^/]+)(?:\/(\w+))?$/.exec(p);
  if (req.method === 'POST' && p === '/instances') {
    const spec = (await body(req)) as InstanceSpec;
    const inst = startInstance(spec);
    return send(res, 200, { id: spec.id, pid: inst.child.pid });
  }
  if (req.method === 'POST' && p === '/exec') {
    const spec = (await body(req)) as InstanceSpec;
    spec.id ??= 'x' + randomBytes(6).toString('hex');
    return send(res, 200, await runOnce(spec));
  }
  if (req.method === 'POST' && p === '/hostfs') {
    const b = await body(req);
    const target = String(b.path);
    if (!target.startsWith(join(DATA, 'inst') + '/')) return send(res, 400, { error: 'path' });
    if (b.op === 'safe-rm' || b.op === 'rmSync' || b.op === 'naive-read') return send(res, 200, asSbx(b.op, target));
    if (b.op === 'remove-instance') { removeInstanceDirs(String(b.id)); return send(res, 200, { ok: true, exists: existsSync(instDirs(String(b.id)).dir) }); }
    if (b.op === 'exists') return send(res, 200, { exists: existsSync(target), lexists: (() => { try { lstatSync(target); return true; } catch { return false; } })() });
    if (b.op === 'caps') { const st = readFileSync('/proc/self/status', 'utf8'); return send(res, 200, { hostProcess: Object.fromEntries(['Uid', 'CapEff', 'CapPrm', 'CapBnd'].map((k) => [k, st.match(new RegExp(`^${k}:\\s*(.*)$`, 'm'))?.[1]])), fsopsChild: asSbx('caps', target) }); }
    if (b.op === 'mkdirs') return send(res, 200, asSbx('mkdirs', target, String(b.dirs)));
    if (b.op === 'write') return send(res, 200, asSbx('write', target, String(b.data)));
    if (b.op === 'ls') { try { return send(res, 200, { entries: readdirSync(target, { withFileTypes: true }).map((e) => ({ name: e.name, type: e.isSymbolicLink() ? 'symlink' : e.isDirectory() ? 'dir' : e.isFile() ? 'file' : e.isSocket() ? 'socket' : e.isFIFO() ? 'fifo' : 'other' })) }); } catch (e) { return send(res, 200, { error: String(e) }); } }
    if (b.op === 'connect') {
      const net = await import('node:net');
      return send(res, 200, await new Promise((r) => { const s = net.connect(target); s.on('connect', () => { s.destroy(); r({ connected: true }); }); s.on('error', (e) => r({ connected: false, code: (e as NodeJS.ErrnoException).code })); }));
    }
    if (b.op === 'read-debug') {
      const out: string[] = [];
      const re = new RegExp(String(b.pattern ?? '.'));
      let total = 0;
      for (const f of readdirSync(target)) {
        const st = lstatSync(join(target, f));
        total += st.size;
        for (const line of readFileSync(join(target, f), 'utf8').split('\n')) if (re.test(line) && out.length < 20000) out.push(line.slice(0, 600));
      }
      return send(res, 200, { text: out.join('\n'), files: readdirSync(target).length, totalBytes: total });
    }
    return send(res, 400, { error: 'op' });
  }
  if (m) {
    const [, id, sub] = m;
    const inst = instances.get(id!);
    if (req.method === 'GET' && sub === 'stats') return send(res, 200, { ...stats(id!), exited: inst?.exited, stderrTail: inst?.stderr.slice(-3000), conn: inst?.conn });
    if (req.method === 'GET' && sub === 'relaylog') return send(res, 200, inst?.relayLog ?? []);
    if (req.method === 'POST' && sub === 'stop') return send(res, 200, await stopInstance(id!));
    if (req.method === 'GET' && sub === 'du') {
      const d = instDirs(id!);
      return send(res, 200, { dshHomeKiB: du(d.dshHome), wsKiB: du(d.ws), homeKiB: du(d.home), df: (() => { try { return execFileSync('df', ['-k', d.dir], { encoding: 'utf8' }).trim().split('\n').pop(); } catch { return ''; } })() });
    }
  }
  return send(res, 404, { error: 'not found' });
}

const boot: { cg: Record<string, unknown>; runsc: string } = { cg: {}, runsc: '' };
boot.cg = cgroupSetup();
boot.runsc = execFileSync(RUNSC, ['--version'], { encoding: 'utf8' }).split('\n')[0]!;
mkdirSync(STATE, { recursive: true });
mkdirSync(join(DATA, 'inst'), { recursive: true });
createHttpServer((req, res) => { handle(req, res).catch((e) => send(res, 500, { error: String(e?.stack ?? e).slice(0, 2000) })); }).listen(7700, '0.0.0.0');
// ACP bridge: first line = instance id, then raw bytes to/from the sandbox stdio (one attachment per instance).
createNetServer((sock) => {
  let head = Buffer.alloc(0);
  const onData = (d: Buffer) => {
    head = Buffer.concat([head, d]);
    const nl = head.indexOf('\n');
    if (nl < 0) return;
    sock.off('data', onData);
    const id = head.subarray(0, nl).toString().trim();
    const inst = instances.get(id);
    if (!inst || inst.attached) { sock.end('ERR no-instance\n'); return; }
    inst.attached = true;
    const rest = head.subarray(nl + 1);
    if (rest.length) inst.child.stdin!.write(rest);
    sock.pipe(inst.child.stdin!);
    inst.child.stdout!.pipe(sock);
    sock.on('error', () => {});
    sock.on('close', () => { inst.attached = false; inst.child.stdout!.unpipe(sock); });
  };
  sock.on('data', onData);
}).listen(7701, '0.0.0.0');
log('pxhost.ready', { cg: boot.cg, runsc: boot.runsc });
