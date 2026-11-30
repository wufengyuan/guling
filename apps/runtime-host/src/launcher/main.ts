#!/usr/bin/env node
// Entry point of a personal host container (spec 039 design 3.1): the launcher, uid 0 with the container's 6
// capabilities. Startup: hardening self-check → kernel probes → cgroup delegation → runsc version → read the host
// secret and mTLS material (root 0400) → start the host process through setpriv (uid 10010, no capabilities,
// no-new-privs) with an inherited IPC channel as the only link. When the host process exits, every sandbox is stopped,
// every data tmpfs unmounted and the launcher exits with 70 so the container restarts empty.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmdirSync, statfsSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  checkHardening, delegateCgroups, hostForm, kernelChecks, LAUNCHER_CAP_MASK, PERSONAL_LAUNCHER_LEAF, PERSONAL_SANDBOX_PARENT, personalRunscGlobalFlags, RUNSC_PATH, versionMatches,
} from '@guling/gvisor';
import { suiteFromEnv, type CryptoSuite } from '@guling/crypto';
import { LauncherError, parseLauncherRequest, type LauncherEvent } from '../launcher-protocol.ts';
import { HOST_UID, Launcher, type LauncherSys, type PrepShape } from './launcher.ts';
import { handOverPlan } from './paths.ts';

const env = process.env;
const log = (e: Record<string, unknown>) => console.log(JSON.stringify({ ts: new Date().toISOString(), src: 'launcher', ...e }));
// Spec 021 AC18 (NFR-SEC-003): the suite before the hardening checks, any secret or the host process; step 4.3c part 1
// refuses GULING_CRYPTO=sm (crypto.sm-not-enabled). The host process inherits GULING_CRYPTO (stamp key, A1); intake
// sandboxes get the suite's HMAC algorithm (A10).
let suite: CryptoSuite;
try {
  suite = suiteFromEnv(env);
} catch (error) {
  log({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-unknown', error: (error as Error).message });
  process.exit(1);
}
const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const int = (name: string, fallback: number) => {
  const n = Number(env[name] ?? fallback);
  if (!Number.isInteger(n) || n <= 0) {
    log({ level: 'error', event: 'launcher.config-invalid', name });
    process.exit(1);
  }
  return n;
};
const ROOT = '/var/lib/guling/p';
const RUN = '/run/rh';
const RUNSC_ROOT = `${RUN}/runsc`;
const BUNDLES = `${RUNSC_ROOT}/bundles`;
const HOST_DIR = `${RUN}/host`;
const CGROUP_ROOT = '/sys/fs/cgroup';
const SBX_MANIFEST = '/opt/sbxroot.json';
const FSOPS = fileURLToPath(new URL('./fsops.ts', import.meta.url));
const HOST_MAIN = fileURLToPath(new URL('../main.ts', import.meta.url));
const hostId = env.HOST_ID ?? '';
if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(hostId)) {
  log({ level: 'error', event: 'launcher.config-invalid', name: 'HOST_ID' });
  process.exit(1);
}

const flags = personalRunscGlobalFlags(RUNSC_ROOT);
const runscOut = (args: string[]) =>
  new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile(RUNSC_PATH, args, { env: {}, timeout: 20_000 }, (error, stdout) => resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout: String(stdout) }));
  });

const sys: LauncherSys = {
  mountTmpfs: (target, sizeMiB) => void execFileSync('mount', ['-t', 'tmpfs', '-o', `size=${sizeMiB}m,mode=0700,uid=65534,gid=65534,nosuid,nodev`, 'tmpfs', target], { stdio: 'ignore', env: {} }),
  umount: (target) => void execFileSync('umount', [target], { stdio: 'ignore', env: {} }),
  // Spec 051 revision: no index / redirect / metacopy features (plain copy-up); nosuid, nodev like every data mount.
  mountOverlay: (lower, upper, work, target) =>
    void execFileSync('mount', ['-t', 'overlay', '-o', `lowerdir=${lower},upperdir=${upper},workdir=${work},index=off,redirect_dir=off,metacopy=off,xino=off,nosuid,nodev`, 'overlay', target], { stdio: 'ignore', env: {} }),
  // Workspace persistence (2026-11-29): a plain bind, then the same nosuid,nodev as every data mount.
  bindMount: (source, target) => {
    execFileSync('mount', ['--bind', source, target], { stdio: 'ignore', env: {} });
    try {
      execFileSync('mount', ['-o', 'remount,bind,nosuid,nodev', target], { stdio: 'ignore', env: {} });
    } catch (error) {
      // Security review L: never left bound without nosuid,nodev (nor bound while the launcher thinks it is not).
      execFileSync('umount', ['--no-canonicalize', target], { stdio: 'ignore', env: {} });
      throw error;
    }
  },
  statfs: (path) => {
    const s = statfsSync(path);
    return { usedBytes: (s.blocks - s.bfree) * s.bsize, freeBytes: s.bavail * s.bsize };
  },
  chownDir: (path, uid, mode) => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      // 2026-11-30: without CAP_FOWNER a directory already handed over cannot be chmod-ed again (EPERM) — keep it as is.
      const plan = handOverPlan(fstatSync(fd), uid, mode);
      if (plan === 'keep') return;
      if (plan === 'refuse') throw new LauncherError('internal', 'directory owned by another user');
      fchmodSync(fd, mode);
      fchownSync(fd, uid, uid);
    } finally {
      closeSync(fd);
    }
  },
  fsops: (op, path, arg, uid) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [FSOPS, op, path, ...(arg === undefined ? [] : [arg])], { uid, gid: uid, env: {}, stdio: ['ignore', 'pipe', 'ignore'], cwd: '/' });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 && out.includes('"ok":true') ? resolve() : reject(new Error(`fsops ${op} failed`))));
    }),
  spawnSandbox: (id, bundleDir) => spawn(RUNSC_PATH, [...flags, 'run', `--bundle=${bundleDir}`, id], { stdio: ['pipe', 'pipe', 'pipe'], env: {}, cwd: '/' }),
  runAux: (id, bundleDir, timeoutMs, maxStdout) =>
    new Promise((resolve) => {
      const child = spawn(RUNSC_PATH, [...flags, 'run', `--bundle=${bundleDir}`, id], { stdio: ['ignore', 'pipe', 'pipe'], env: {}, cwd: '/' });
      const chunks: Buffer[] = [];
      let size = 0;
      let timedOut = false;
      let overflow = false;
      child.stdout.on('data', (d: Buffer) => {
        if (size + d.length > maxStdout) {
          overflow = true;
          void runscOut([...flags, 'kill', id, 'KILL']);
          return;
        }
        size += d.length;
        chunks.push(d);
      });
      // stderr stays in the launcher and is never logged (it may carry instance data).
      child.stderr.resume();
      const timer = setTimeout(() => {
        timedOut = true;
        void runscOut([...flags, 'kill', id, 'KILL']);
        setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
      }, timeoutMs);
      child.on('error', () => undefined);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(chunks), timedOut, overflow });
      });
    }),
  runsc: async (op, id) => {
    const r = await runscOut(op === 'kill' ? [...flags, 'kill', id, 'KILL'] : [...flags, 'delete', '--force', id]);
    if (r.code !== 0) throw new Error(`runsc ${op} failed`);
  },
  runscList: async () => {
    const r = await runscOut([...flags, 'list', '-quiet']);
    if (r.code !== 0) throw new Error('runsc list failed');
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  },
  memoryCurrent: (id) => {
    try {
      return Number(readFileSync(`${CGROUP_ROOT}/${PERSONAL_SANDBOX_PARENT}/${id}/memory.current`, 'utf8'));
    } catch {
      return undefined;
    }
  },
  removeCgroup: (id) => rmdirSync(`${CGROUP_ROOT}/${PERSONAL_SANDBOX_PARENT}/${id}`),
  cgroupExists: (id) => existsSync(`${CGROUP_ROOT}/${PERSONAL_SANDBOX_PARENT}/${id}`),
  readCgroup: (id) => {
    const dir = `${CGROUP_ROOT}/${PERSONAL_SANDBOX_PARENT}/${id}`;
    if (!existsSync(dir)) return undefined;
    const out: Record<string, string> = {};
    for (const f of ['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max']) {
      try {
        out[f] = readFileSync(`${dir}/${f}`, 'utf8').trim();
      } catch {
        // not yet written
      }
    }
    return out;
  },
};

// 1. Hardening (Seccomp 2, NoNewPrivs 1, exactly the 6 capabilities, seccomp canary).
const hardening = await checkHardening({
  readStatus: () => readFileSync('/proc/self/status', 'utf8'),
  expectedMask: LAUNCHER_CAP_MASK,
  runCanary: () =>
    new Promise((resolve) => {
      execFile('/usr/local/bin/seccomp-canary', [], { timeout: 5_000, env: {} }, (error, stdout) => resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout: String(stdout) }));
    }),
});
// 2. Kernel probes: the form; PERSONAL_FORM=dev may only lower it.
const read = (p: string) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
};
const checks = kernelChecks({ uidMap: read('/proc/self/uid_map') ?? '', ptraceScope: read('/proc/sys/kernel/yama/ptrace_scope'), mountInfo: read('/proc/self/mountinfo') ?? '' });
const form = hostForm(checks, env.PERSONAL_FORM);
// 3. cgroup delegation (the development form tolerates a writable root limit: the external supervisor checks it).
const delegation = hardening.ok
  ? delegateCgroups({
      remountReadWrite: (root) => void execFileSync('mount', ['-o', 'remount,rw,nosuid,nodev,noexec', root], { stdio: 'ignore', env: {} }),
      mountInfo: () => readFileSync('/proc/self/mountinfo', 'utf8'),
      readFile: (path) => readFileSync(path, 'utf8'),
      writeFile: (path, data) => writeFileSync(path, data),
      mkdir: (path) => mkdirSync(path, { recursive: true }),
    }, CGROUP_ROOT, form === 'production' ? 'strict' : 'supervised', { parent: PERSONAL_SANDBOX_PARENT, leaf: PERSONAL_LAUNCHER_LEAF })
  : { ok: false as const, reason: 'hardening failed' };
// 4. runsc version against the image manifest.
let runscOk = false;
try {
  const manifest = JSON.parse(readFileSync(SBX_MANIFEST, 'utf8')) as { gvisorVersion: string; binaries?: string[] };
  // Security review M3: runsc and its sidecars are exactly the recorded files of the verified package.
  const binariesOk = (manifest.binaries ?? []).length > 0 && (manifest.binaries ?? []).every((line) => {
    const [hash, path] = line.split(/\s+/);
    return path !== undefined && !path.includes('..') && createHash('sha512').update(readFileSync(`/usr/local/bin/${path}`)).digest('hex') === hash;
  });
  if (!binariesOk) log({ level: 'alert', event: 'launcher.gvisor-binaries-mismatch' });
  runscOk = binariesOk && versionMatches((await runscOut(['--version'])).stdout, manifest.gvisorVersion);
} catch {
  runscOk = false;
}
const sandboxOk = hardening.ok && delegation.ok && runscOk;
log({ event: 'launcher.selfcheck', sandbox: sandboxOk ? 'available' : 'unavailable', hardening: hardening.problems, cgroup: delegation.ok ? 'ok' : delegation.reason, runsc: runscOk, form, checks });

for (const d of [RUNSC_ROOT, BUNDLES]) mkdirSync(d, { recursive: true, mode: 0o700 });
mkdirSync(HOST_DIR, { recursive: true, mode: 0o700 });
sys.chownDir(HOST_DIR, HOST_UID, 0o700);
if (readdirSync(ROOT).length > 0) log({ level: 'warn', event: 'launcher.root-not-empty' });
// Workspace persistence (2026-11-29, prototype period): only for instance hosts of the development form (production
// needs a per-workspace quota first, spec 039 R109); the keep root must be a real directory (a persistent volume).
let workspaceKeep: string | undefined;
if (env.WORKSPACE_KEEP_DIR !== undefined && env.WORKSPACE_KEEP_DIR !== '' && env.HOST_CLASS !== 'intake') {
  const keep = env.WORKSPACE_KEEP_DIR;
  const st = (() => {
    try {
      return lstatSync(keep);
    } catch {
      return undefined;
    }
  })();
  if (form === 'production') log({ level: 'warn', event: 'launcher.workspace-keep-ignored', reason: 'production form' });
  else if (!keep.startsWith('/') || st === undefined || !st.isDirectory() || st.isSymbolicLink()) log({ level: 'alert', event: 'launcher.workspace-keep-invalid' });
  else {
    chmodSync(keep, 0o711);
    workspaceKeep = keep;
  }
}

// 5. Secrets (root 0400 compose secrets): read here, handed over the inherited channel only (N6).
let init: LauncherEvent;
try {
  init = {
    ev: 'init',
    hostId,
    hostSecret: readFileSync(env.HOST_SECRET_FILE ?? '/run/secrets/runtime_host_secret', 'utf8').trim(),
    tls: { ca: readFileSync(env.RELAY_TLS_CA_FILE ?? '/run/secrets/relay_ca', 'utf8'), cert: readFileSync(env.RELAY_TLS_CERT_FILE ?? '/run/secrets/relay_cert', 'utf8'), key: readFileSync(env.RELAY_TLS_KEY_FILE ?? '/run/secrets/relay_key', 'utf8') },
  };
} catch {
  log({ level: 'error', event: 'launcher.secrets-unreadable' });
  process.exit(1);
}
// N6: compose file secrets cannot be guaranteed root 0400 (spec 038 E1 (c)); once read, every secret directory is covered
// with an empty root 0700 tmpfs so the host process cannot even see the files.
for (const d of new Set([env.HOST_SECRET_FILE ?? '/run/secrets/x', env.RELAY_TLS_CA_FILE ?? '/run/secrets/x', env.RELAY_TLS_CERT_FILE ?? '/run/secrets/x', env.RELAY_TLS_KEY_FILE ?? '/run/secrets/x'].map((f) => f.slice(0, f.lastIndexOf('/'))))) {
  try {
    execFileSync('mount', ['-t', 'tmpfs', '-o', 'size=4k,mode=0700,nosuid,nodev,noexec', 'tmpfs', d], { stdio: 'ignore', env: {} });
  } catch {
    log({ level: 'error', event: 'launcher.secrets-not-hidden', dir: d });
    process.exit(1);
  }
}

// 6. The host process: uid 10010, no capabilities, no-new-privs, a filtered environment.
const pass = ['GULING_CRYPTO', 'HOST_CLASS', 'HOST_ID', 'PORT', 'HOST', 'MAX_INSTANCES', 'RELAY_CONN_MAX', 'RELAY_UPSTREAM_MODEL', 'RELAY_UPSTREAM_DP', 'RELAY_UPSTREAM_PKG', 'RELAY_SERVERNAME_MODEL', 'RELAY_SERVERNAME_DP', 'RELAY_SERVERNAME_PKG', 'NODE_ENV', 'TZ'];
const hostEnv: Record<string, string> = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: HOST_DIR, PERSONAL_HOST_DIR: HOST_DIR };
for (const k of pass) if (env[k] !== undefined) hostEnv[k] = env[k]!;
const host: ChildProcess = spawn('/usr/bin/setpriv', [
  `--reuid=${HOST_UID}`, `--regid=${HOST_UID}`, '--clear-groups', '--inh-caps=-all', '--bounding-set=-all', '--ambient-caps=-all', '--no-new-privs', process.execPath, HOST_MAIN,
], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], env: hostEnv, cwd: '/' });

const launcher = new Launcher({
  intakeHmacAlg: suite!.hash.name,
  root: ROOT,
  bundles: BUNDLES,
  rootfs: env.SANDBOX_ROOTFS ?? '/opt/sbxroot',
  maxInstances: int('MAX_INSTANCES', 4),
  budgetMiB: int('HOST_DATA_BUDGET_MIB', 2048),
  devQuotaCapMiB: int('DEV_QUOTA_CAP_MIB', 512),
  form,
  checks,
  sandboxOk,
  policy: {
    allowedCommands: list(env.ALLOWED_COMMANDS),
    allowedEntries: list(env.ALLOWED_ENTRIES),
    allowedFlags: list(env.ALLOWED_FLAGS),
    // Spec 043: an authoring host also lets the dialect's registry variable through (value checked at create).
    allowedEnv: ['HOME', 'TMPDIR', 'LANG', 'TZ', ...list(env.ALLOWED_ENV), ...(env.HOST_CLASS === 'personal-nonprod' ? list(env.AUTHORING_ENV) : [])],
    allowedInstanceSecrets: list(env.ALLOWED_INSTANCE_SECRETS),
  },
  sys,
  log,
  // Spec 040 design 4.2: the fixed preparation / verify shapes of this image's DSH (from the dialect, PREP_SHAPE).
  ...(env.PREP_SHAPE ? { prep: JSON.parse(env.PREP_SHAPE) as PrepShape } : {}),
  ...(env.WSOPS_SHAPE ? { wsopsShape: env.WSOPS_SHAPE } : {}),
  workspaceOpsMax: Math.min(int('WORKSPACE_OPS_MAX', 2), 2),
  // Spec 041: intake hosts (no instances, no relay upstream, the read-only vulnerability database).
  hostClass: env.HOST_CLASS === 'intake' ? 'intake' : env.HOST_CLASS === 'personal-nonprod' ? 'personal-nonprod' : 'personal',
  // Spec 043 AC7: the dialect's packing shape (PACK_SHAPE) and the packing time limit.
  ...(env.PACK_SHAPE ? { packShape: env.PACK_SHAPE } : {}),
  ...(env.HOST_CLASS === 'personal-nonprod' ? { authoringEnv: list(env.AUTHORING_ENV) } : {}),
  packTimeoutMs: Math.min(Math.max(int('AUTHORING_PACK_TIMEOUT_MS', 120_000), 30_000), 300_000),
  ...(env.INTAKE_VULNDB_DIR ? { vulndbDir: env.INTAKE_VULNDB_DIR } : {}),
  archiveMaxBytes: Math.min(int('MARKET_ARCHIVE_MAX_BYTES', 67_108_864), 67_108_864),
  intakeJobsMax: 2,
  ...(workspaceKeep === undefined ? {} : { workspaceKeep }),
  emit: (event, handle) => {
    if (host.connected) host.send(event, handle as Socket | undefined);
  },
});

if (env.HOST_CLASS === 'intake') {
  if (env.RELAY_UPSTREAM_MODEL !== undefined || env.RELAY_UPSTREAM_DP !== undefined || env.RELAY_UPSTREAM_PKG !== undefined || env.INTAKE_VULNDB_DIR === undefined) {
    log({ level: 'error', event: 'launcher.intake-config-invalid' });
    process.exit(1);
  }
  launcher.clearIntakeJobs();
}

let exiting = false;
const exitAll = async (reason: string) => {
  if (exiting) return;
  exiting = true;
  log({ level: 'warn', event: 'launcher.host-exited', reason });
  await launcher.shutdownAll();
  process.exit(70);
};
host.on('exit', (code, signal) => void exitAll(`code=${code} signal=${signal}`));
host.on('error', () => void exitAll('spawn-error'));
host.on('message', (raw: unknown) => {
  let req;
  try {
    req = parseLauncherRequest(raw);
  } catch (error) {
    const rid = typeof (raw as { rid?: unknown })?.rid === 'number' ? (raw as { rid: number }).rid : 0;
    const e = error instanceof LauncherError ? error : new LauncherError('launch-invalid', 'invalid message');
    if (host.connected) host.send({ rid, ok: false, code: e.code, message: e.message });
    return;
  }
  void launcher.handle(req).then((res) => {
    if (host.connected) host.send(res);
  });
});
host.send(init);
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => host.kill('SIGTERM'));
