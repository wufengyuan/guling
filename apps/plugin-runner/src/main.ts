#!/usr/bin/env node
// Composition root of the plugin runner (spec 038 design 3 "启动" steps 1–7). Started by the container init (PID 1),
// as container root with exactly SYS_ADMIN, SETUID, SETGID, SYS_CHROOT under the custom seccomp profile.
//
//   RUNNER_CLASS=trial|production RUNNER_ID=<id> [RUNNER_KEY_CHECK=strict|shape] [RUNNER_KEY_FILE=/run/secrets/control_key]
//   [BUS_PUBLIC_KEY_FILE=/run/secrets/bus_public_key] [BUS_KID=data-plane] [LISTEN_HOST=0.0.0.0]
//   [CONTROL_PORT=7171] [MCP_PORT=8080] [PLUGIN_DIR=/run/plugin] [GULING_CRYPTO=intl] node src/main.ts
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serviceTokenSignerFromPem, suiteFromEnv, type CryptoSuite, type ServiceTokenSigner } from '@guling/crypto';
import { CGROUP_ROOT, SANDBOX_PARENT, delegateCgroups, parseRootLimitsMode } from '@guling/gvisor';
import { createControlServer } from './control.ts';
import { checkHardening } from '@guling/gvisor';
import { EXIT_CONFIG, KeyFileError, parseKeyCheckMode, readKeyFile } from './keyfile.ts';
import { createMcpServer } from './mcp.ts';
import { LIMIT_FILES } from './supervisor.ts';
import { EXPECTED_SANDBOX_CGROUP } from './oci.ts';
import { Runner, type RunnerClass } from './runner.ts';
import { listArgs, RUNSC_PATH } from '@guling/gvisor';
import { SandboxRunner } from './sandbox.ts';
import { runscSelfCheck } from '@guling/gvisor';
import { startupSandboxStatus } from './startup.ts';

const env = process.env;
const log = (event: string, data: Record<string, unknown> = {}) => {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level: event.includes('error') || event.includes('residue') || event.includes('unavailable') ? 'warn' : 'info', event, ...data })}\n`);
};
const fatal = (message: string): never => {
  console.error(JSON.stringify({ level: 'fatal', event: 'runner.config-invalid', message }));
  process.exit(EXIT_CONFIG);
};

// 0. Spec 021 AC18 (NFR-SEC-003): the suite before any key is read or any listener exists (both runner classes); step
// 4.3c part 1 refuses GULING_CRYPTO=sm (crypto.sm-not-enabled).
let suite: CryptoSuite;
try {
  suite = suiteFromEnv(env);
} catch (error) {
  console.error(JSON.stringify({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-unknown', message: (error as Error).message }));
  process.exit(EXIT_CONFIG);
}
// 1. Configuration. Spec 044: the data class has its own composition root (same image and container settings).
if (env.RUNNER_CLASS === 'data') {
  await import('./data/main.ts');
  await new Promise(() => undefined);
}
const runnerClass = env.RUNNER_CLASS;
if (runnerClass !== 'trial' && runnerClass !== 'production') fatal('RUNNER_CLASS must be trial or production');
const runnerId = env.RUNNER_ID ?? '';
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(runnerId)) fatal('RUNNER_ID is required');
const listenHost = env.LISTEN_HOST ?? '0.0.0.0';
// strict by default; `supervised` only for the trial class (see cgroup.ts), anything else is a configuration error.
const rootLimitsMode = parseRootLimitsMode(env.RUNNER_CGROUP_ROOT_LIMITS, runnerClass ?? '') ?? fatal('RUNNER_CGROUP_ROOT_LIMITS must be strict, or supervised for the trial class');
const pluginDir = env.PLUGIN_DIR ?? '/run/plugin';
const paths = {
  sourceDir: join(pluginDir, 'src'),
  callsDir: join(pluginDir, 'calls'),
  runscRoot: join(pluginDir, 'runsc'),
  cgroupRoot: CGROUP_ROOT,
};
const SANDBOX_MANIFEST = '/opt/plugin-sandbox/manifest.json';

// 2. Control key: O_NOFOLLOW + fstat on the same descriptor, read once, kept in memory only.
let keyCheckMode: 'strict' | 'shape' = 'strict';
let controlKey: Buffer;
let verifier: ServiceTokenSigner;
try {
  keyCheckMode = parseKeyCheckMode(env.RUNNER_KEY_CHECK);
  controlKey = readKeyFile(env.RUNNER_KEY_FILE ?? '/run/secrets/control_key', keyCheckMode);
  // Spec 021 table A A3: connector-runner tokens are verified with the suite's algorithm only (EdDSA intl).
  verifier = serviceTokenSignerFromPem(suite!, env.BUS_KID ?? 'data-plane', undefined, readFileSync(env.BUS_PUBLIC_KEY_FILE ?? '/run/secrets/bus_public_key', 'utf8'));
} catch (error) {
  fatal(error instanceof KeyFileError ? error.message : 'bus public key unreadable');
}

const bootNonce = randomBytes(16).toString('hex');
const helpers = new Set<number>();
const runsc = (args: string[]) =>
  new Promise<{ code: number | null; stdout: string }>((resolve) => {
    execFile(RUNSC_PATH, args, { timeout: 10_000, env: {}, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout: String(stdout) });
    });
  });

let exiting = false;
const exit = (reason: string) => {
  if (exiting) return;
  exiting = true;
  log('runner.exit', { reason });
  setTimeout(() => process.exit(reason === 'recycle' || reason === 'sigterm' ? 0 : 1), 50);
};

const sandbox = new SandboxRunner({
  paths,
  spawn,
  runsc,
  fs: {
    mkdir: (path, mode) => mkdirSync(path, { mode }),
    writeFile: (path, data, mode) => writeFileSync(path, data, { mode, flag: 'wx' }),
    rm: (path) => rmSync(path, { recursive: true, force: true }),
    rmdir: (path) => rmdirSync(path),
  },
  residue: {
    runscList: async () => {
      const r = await runsc(listArgs(paths.runscRoot));
      if (r.code !== 0) throw new Error('runsc list failed');
      return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    },
    sandboxCgroups: () => readdirSync(join(CGROUP_ROOT, SANDBOX_PARENT), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name),
    pids: () => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number),
    selfPid: process.pid,
    helperPids: () => helpers,
  },
  helpers,
  nodePath: process.execPath,
  exit,
  log,
  crypto: suite!.id,
});

const runner = new Runner({
  bundleHash: suite!.hash,
  rootLimits: rootLimitsMode,
  keyCheck: keyCheckMode,
  runnerId,
  runnerClass: runnerClass as RunnerClass,
  bootNonce,
  userns: usernsOf(),
  sourceDir: paths.sourceDir,
  makeSourceDir: (path) => mkdirSync(path, { recursive: true, mode: 0o755 }),
  writeSource: (path, content) => writeFileSync(path, content, { mode: 0o444, flag: 'wx' }),
  sandbox,
  exit,
});

/** Diagnostics only (design 3a): `host` for the identity map, `remapped` otherwise. */
function usernsOf(): string {
  try {
    const map = readFileSync('/proc/self/uid_map', 'utf8').trim().split(/\s+/);
    return map.join(' ') === '0 0 4294967295' ? 'host' : 'remapped';
  } catch {
    return 'unknown';
  }
}

const clearDir = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
};

/** Reads the per-sandbox limits while the probe sandbox is alive; runsc applies them shortly after creating the dir. */
async function readSandboxCgroup(id: string): Promise<Record<string, string>> {
  const dir = join(CGROUP_ROOT, SANDBOX_PARENT, id);
  const read = () => {
    const out: Record<string, string> = {};
    for (const f of LIMIT_FILES) {
      try {
        out[f] = readFileSync(join(dir, f), 'utf8').trim();
      } catch {
        // missing → mismatch
      }
    }
    return out;
  };
  let last: Record<string, string> = {};
  for (let i = 0; i < 250; i++) {
    last = read();
    if (Object.entries(EXPECTED_SANDBOX_CGROUP).every(([f, v]) => last[f] === v)) return last;
    await new Promise((r) => setTimeout(r, 20));
  }
  return last;
}

async function selfCheck(): Promise<{ ok: boolean; problems: string[] }> {
  for (const dir of [paths.callsDir, paths.runscRoot, paths.sourceDir]) clearDir(dir);
  let manifest: { topLevel: string[]; gvisorVersion: string };
  try {
    manifest = JSON.parse(readFileSync(SANDBOX_MANIFEST, 'utf8')) as typeof manifest;
  } catch {
    return { ok: false, problems: ['sandbox manifest unreadable'] };
  }
  return runscSelfCheck({
    runscVersion: async () => (await runsc(['--version'])).stdout,
    lockedVersion: manifest.gvisorVersion,
    expectedRoot: manifest.topLevel,
    expectedCgroup: EXPECTED_SANDBOX_CGROUP,
    run: (request, options) => sandbox.run(request, options),
    readSandboxCgroup,
  });
}

// 3.–5. Hardening, cgroup delegation, runsc self-check.
const status = await startupSandboxStatus({
  hardening: () =>
    checkHardening({
      readStatus: () => readFileSync('/proc/self/status', 'utf8'),
      runCanary: () =>
        new Promise((resolve) => {
          execFile('/usr/local/bin/seccomp-canary', [], { timeout: 5_000, env: {} }, (error, stdout) => {
            resolve({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout: String(stdout) });
          });
        }),
    }),
  delegate: () => {
    const result = delegateCgroups({
      remountReadWrite: (root) => void execFileSync('mount', ['-o', 'remount,rw,nosuid,nodev,noexec', root], { stdio: 'ignore', env: {} }),
      mountInfo: () => readFileSync('/proc/self/mountinfo', 'utf8'),
      readFile: (path) => readFileSync(path, 'utf8'),
      writeFile: (path, data) => writeFileSync(path, data),
      mkdir: (path) => mkdirSync(path, { recursive: true }),
    }, CGROUP_ROOT, rootLimitsMode);
    if (result.ok && result.rootLimitsWritable === true) log('plugin.runner-root-limits-writable', { mode: rootLimitsMode });
    return result;
  },
  selfCheck,
  log,
});
if (!exiting) {
  // A residue during the self-check makes the runner exit instead.
  runner.sandboxStatus = status;
  // 6. userns is diagnostics only (read above). 7. Fresh source dir; listen.
  try {
    clearDir(paths.sourceDir);
  } catch {
    runner.sandboxStatus = 'unavailable';
  }
  const control = createControlServer(runner, controlKey!, log);
  const mcp = createMcpServer(runner, { runnerId, verifier: verifier!, log });
  control.listen(Number(env.CONTROL_PORT ?? 7171), listenHost);
  mcp.listen(Number(env.MCP_PORT ?? 8080), listenHost);
  log('runner.ready', { runnerId, class: runnerClass, sandbox: runner.sandboxStatus, userns: runner.state().userns });
  process.on('SIGTERM', () => exit('sigterm'));
  process.on('SIGINT', () => exit('sigterm'));
}
