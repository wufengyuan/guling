// `pnpm plugin-runner:image:check` (spec 038 design 3 "镜像检查", AC5): builds the runner image, starts a runner
// container exactly as compose will (4 capabilities, custom seccomp, cgroup: private, own slice, read-only root,
// tmpfs + two tmpfs volumes, init) plus its supervisor, and runs apps/plugin-runner/test/image/*.test.ts against them
// with the real runsc. Only resources named guling-plugin-runner-check* are created, and all are removed at the end.
//
//   node apps/plugin-runner/image/check.ts [--no-build] [--keep]
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
export const IMAGE = 'guling-plugin-runner:check';
export const NAME = 'guling-plugin-runner-check';
export const SLICE = `${NAME}.slice`;
const WORK = join(ROOT, '.tmp/plugin-runner/check');

/** The runner container's limits; the supervisor is configured with the same values (limitsMatch). */
export const RUNNER_LIMITS = { memory: '768m', memoryBytes: '805306368', swapMax: '0', pids: '256', cpuMax: '100000 100000' };

const docker = (args: string[], options: { quiet?: boolean } = {}) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: options.quiet === true ? ['ignore', 'pipe', 'ignore'] : ['ignore', 'pipe', 'inherit'] }).trim();
const tryDocker = (args: string[]) => spawnSync('docker', args, { stdio: 'ignore' });

export interface CheckEnv {
  runner: string;
  supervisor: string;
  image: string;
  controlUrl: string;
  mcpUrl: string;
  supervisorUrl: string;
  controlKey: string;
  supervisorKey: string;
  busPrivatePem: string;
  busKid: string;
  runnerId: string;
  seccompProfile: string;
  mobyProfile: string;
  slice: string;
  limits: typeof RUNNER_LIMITS;
}

function cleanup(): void {
  tryDocker(['rm', '-f', NAME, `${NAME}-sup`]);
  tryDocker(['volume', 'rm', '-f', `${NAME}-calls`, `${NAME}-runsc`]);
  // The slice created by --cgroup-parent stays in the Docker Desktop VM; remove it only if empty (rmdir).
  tryDocker(['run', '--rm', '--name', `${NAME}-cgclean`, '--network', 'none', '-v', '/sys/fs/cgroup:/cg', IMAGE, 'sh', '-c', `[ -d /cg/${SLICE} ] && rmdir /cg/${SLICE}; true`]);
}

function port(container: string, inner: number): string {
  return docker(['port', container, `${inner}/tcp`]).split('\n')[0]!.replace('0.0.0.0', '127.0.0.1');
}

async function waitHealthy(url: string, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(2_000) })).ok) return;
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`not healthy: ${url}`);
}

async function main(): Promise<number> {
  const build = !process.argv.includes('--no-build');
  const keep = process.argv.includes('--keep');
  if (build) execFileSync('docker', ['build', '-f', join(HERE, 'Dockerfile'), '-t', IMAGE, ROOT], { stdio: 'inherit' });
  execFileSync(process.execPath, [join(HERE, 'gen-seccomp.ts'), '--check'], { stdio: 'inherit' });
  cleanup();
  rmSync(WORK, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true, mode: 0o700 });
  // Synthetic keys for this check only (never used elsewhere).
  const controlKey = randomBytes(32).toString('base64url');
  const supervisorKey = randomBytes(32).toString('base64url');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const files = {
    control: join(WORK, 'control.key'),
    supervisor: join(WORK, 'supervisor.key'),
    busPublic: join(WORK, 'bus-public.pem'),
    busPrivate: join(WORK, 'bus-private.pem'),
  };
  writeFileSync(files.control, controlKey);
  writeFileSync(files.supervisor, supervisorKey);
  writeFileSync(files.busPublic, publicKey.export({ type: 'spki', format: 'pem' }));
  writeFileSync(files.busPrivate, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  for (const f of [files.control, files.supervisor, files.busPublic]) chmodSync(f, 0o444);
  const seccomp = join(HERE, 'seccomp-plugin-runner.json');
  const runnerId = 'plugin-check';
  let status = 1;
  try {
    for (const v of ['calls', 'runsc']) {
      docker(['volume', 'create', '--driver', 'local', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', 'o=size=32m,uid=0,gid=10002,mode=0750,nosuid,nodev,noexec', `${NAME}-${v}`], { quiet: true });
    }
    docker(['run', '-d', '--name', NAME,
      '--user', '0:0', '--init',
      '--cap-drop', 'ALL', '--cap-add', 'SYS_ADMIN', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'SYS_CHROOT',
      '--security-opt', 'no-new-privileges:true', '--security-opt', `seccomp=${seccomp}`,
      '--read-only', '--cgroupns', 'private', '--cgroup-parent', SLICE,
      '--tmpfs', '/run/plugin:size=32m,mode=0755,nosuid,nodev', '--tmpfs', '/tmp:size=4m,mode=0755,noexec,nosuid,nodev',
      '-v', `${NAME}-calls:/run/plugin/calls`, '-v', `${NAME}-runsc:/run/plugin/runsc`,
      '-v', `${files.control}:/run/secrets/control_key:ro`, '-v', `${files.busPublic}:/run/secrets/bus_public_key:ro`,
      '--memory', RUNNER_LIMITS.memory, '--memory-swap', RUNNER_LIMITS.memory, '--cpus', '1', '--pids-limit', RUNNER_LIMITS.pids,
      '-e', 'RUNNER_CLASS=trial', '-e', `RUNNER_ID=${runnerId}`, '-e', 'RUNNER_KEY_CHECK=shape', '-e', 'RUNNER_CGROUP_ROOT_LIMITS=supervised',
      '-p', '127.0.0.1::7171', '-p', '127.0.0.1::8080',
      IMAGE], { quiet: true });
    const controlUrl = `http://${port(NAME, 7171)}`;
    await waitHealthy(`${controlUrl}/healthz`, 120_000);
    docker(['run', '-d', '--name', `${NAME}-sup`,
      '--user', '10002:10002', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--read-only',
      '-v', `/sys/fs/cgroup/${SLICE}:/obs/slice:ro`, '-v', `${NAME}-calls:/obs/calls:ro`, '-v', `${NAME}-runsc:/obs/runsc:ro`,
      '-v', `${files.supervisor}:/run/secrets/supervisor_key:ro`,
      '--memory', '128m', '--pids-limit', '32',
      '-e', 'SUP_MODE=plugin', '-e', 'RUNNER_KEY_CHECK=shape',
      '-e', `SUP_EXPECT_MEMORY_MAX=${RUNNER_LIMITS.memoryBytes}`, '-e', `SUP_EXPECT_SWAP_MAX=${RUNNER_LIMITS.swapMax}`,
      '-e', `SUP_EXPECT_PIDS_MAX=${RUNNER_LIMITS.pids}`, '-e', `SUP_EXPECT_CPU_MAX=${RUNNER_LIMITS.cpuMax}`,
      '-p', '127.0.0.1::9444',
      IMAGE, 'node', 'src/supervisor-main.ts'], { quiet: true });
    const supervisorUrl = `http://${port(`${NAME}-sup`, 9444)}`;
    await waitHealthy(`${supervisorUrl}/healthz`, 60_000);
    const env: CheckEnv = {
      runner: NAME,
      supervisor: `${NAME}-sup`,
      image: IMAGE,
      controlUrl,
      mcpUrl: `http://${port(NAME, 8080)}/mcp`,
      supervisorUrl,
      controlKey,
      supervisorKey,
      busPrivatePem: files.busPrivate,
      busKid: 'data-plane',
      runnerId,
      seccompProfile: seccomp,
      mobyProfile: join(ROOT, '.tmp/plugin-runner/moby-seccomp-default.json'),
      slice: SLICE,
      limits: RUNNER_LIMITS,
    };
    const envFile = join(WORK, 'env.json');
    writeFileSync(envFile, JSON.stringify(env, null, 2), { mode: 0o600 });
    const vitest = spawnSync(join(ROOT, 'node_modules/.bin/vitest'), ['run', '--config', join(ROOT, 'apps/plugin-runner/test/image/vitest.config.ts')], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, PLUGIN_RUNNER_CHECK_ENV: envFile },
    });
    status = vitest.status ?? 1;
    if (status !== 0) spawnSync('docker', ['logs', '--tail', '40', NAME], { stdio: 'inherit' });
  } finally {
    if (!keep) {
      cleanup();
      rmSync(WORK, { recursive: true, force: true });
    }
  }
  return status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(await main());
