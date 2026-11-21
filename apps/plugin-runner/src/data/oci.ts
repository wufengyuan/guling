// OCI specs and runsc command lines of the data runner (spec 044 design 4.2, 4.3; security M1, L12). Content locked by
// test/data-sandbox.test.ts and data-install.test.ts: no network namespace content, read-only roots, uid 65534, no
// capabilities at all, per-sandbox cgroups, no runsc debug or strace, credentials never in the spec (fd 3 only).
import { runscGlobalFlags } from '@guling/gvisor';

export const DATA_ROOTFS = '/opt/data-sandbox/rootfs';
export const DATA_UID = 65534;
export const NODE_BIN = '/usr/local/bin/node';
export const DATA_INIT = '/opt/guling/data-init.ts';
export const DATA_INSTALL = '/opt/guling/data-install.ts';
/** Cgroup parent of every data and install sandbox (the supervisor reports its children, design 4.9). */
export const DATA_SANDBOX_PARENT = 'guling-data';

export interface DataLimits {
  memoryBytes: number;
  pids: number;
  cpuQuota: number;
  cpuPeriod: number;
}
/** Design 4.3: 512 MiB / 64 pids / 1 core per data sandbox. */
export const DATA_SANDBOX_LIMITS: DataLimits = { memoryBytes: 512 * 1024 * 1024, pids: 64, cpuQuota: 100_000, cpuPeriod: 100_000 };
/** Design 4.2: 1 GiB / 128 pids / 1 core per install sandbox. */
export const INSTALL_SANDBOX_LIMITS: DataLimits = { memoryBytes: 1024 * 1024 * 1024, pids: 128, cpuQuota: 100_000, cpuPeriod: 100_000 };

const ID = /^d[0-9a-f]{16}$/;
export function assertDataId(id: string): void {
  if (!ID.test(id)) throw new Error('invalid data sandbox id');
}

/** Global flags: the plugin-runner set with `--host-uds=open` (relay sockets are bind-mounted). Never debug or strace. */
export function dataRunscGlobalFlags(stateRoot: string): string[] {
  return runscGlobalFlags(stateRoot).map((f) => (f === '--host-uds=none' ? '--host-uds=open' : f));
}

/**
 * `runsc … run --pass-fd=3:3 --bundle=<dir> <id>`: fd 3 of runsc becomes fd 3 of process 1 (the credential pipe, E4).
 * Only data sandboxes (credential pipe, relay sockets) get `--host-uds=open`; the install sandbox keeps the plugin
 * runner's `--host-uds=none` (security re-review 2: it never needs a host Unix socket).
 */
export function dataRunArgs(stateRoot: string, bundleDir: string, id: string, passCredentialFd: boolean): string[] {
  assertDataId(id);
  return [...(passCredentialFd ? dataRunscGlobalFlags(stateRoot) : runscGlobalFlags(stateRoot)), 'run', ...(passCredentialFd ? ['--pass-fd=3:3'] : []), `--bundle=${bundleDir}`, id];
}
export const dataKillArgs = (stateRoot: string, id: string) => (assertDataId(id), [...dataRunscGlobalFlags(stateRoot), 'kill', id, 'KILL']);
export const dataDeleteArgs = (stateRoot: string, id: string) => (assertDataId(id), [...dataRunscGlobalFlags(stateRoot), 'delete', '--force', id]);

const ro = (source: string, destination: string) => ({ destination, type: 'bind', source, options: ['rbind', 'ro', 'nosuid', 'nodev'] });
const roTmpfs = (destination: string) => ({ destination, type: 'tmpfs', source: 'tmpfs', options: ['ro', 'nosuid', 'nodev', 'noexec', 'size=64k', 'mode=1777'] });
const NO_CAPS = { bounding: [], effective: [], inheritable: [], permitted: [], ambient: [] };

function base(id: string, args: string[], env: string[], cwd: string, mounts: unknown[], limits: DataLimits, rootfs: string, uid = DATA_UID) {
  assertDataId(id);
  return {
    ociVersion: '1.0.2',
    process: {
      terminal: false,
      user: { uid, gid: uid, additionalGids: [] },
      args,
      env,
      cwd,
      capabilities: NO_CAPS,
      rlimits: [{ type: 'RLIMIT_NOFILE', hard: 512, soft: 512 }, { type: 'RLIMIT_CORE', hard: 0, soft: 0 }],
      noNewPrivileges: true,
    },
    root: { path: rootfs, readonly: true },
    hostname: 'data',
    mounts: [
      { destination: '/proc', type: 'proc', source: 'proc' },
      { destination: '/dev', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'strictatime', 'mode=755', 'size=64k'] },
      { destination: '/sys', type: 'sysfs', source: 'sysfs', options: ['nosuid', 'noexec', 'nodev', 'ro'] },
      ...mounts,
    ],
    linux: {
      namespaces: [{ type: 'pid' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' }, { type: 'network' }],
      cgroupsPath: `/${DATA_SANDBOX_PARENT}/${id}`,
      resources: { memory: { limit: limits.memoryBytes, swap: limits.memoryBytes }, pids: { limit: limits.pids }, cpu: { quota: limits.cpuQuota, period: limits.cpuPeriod } },
      maskedPaths: ['/proc/kcore', '/proc/keys', '/proc/timer_list', '/sys/firmware'],
      readonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
    },
  };
}

export interface DataSandboxMounts {
  /** Install output directory (read-only at /pkg). */
  pkgDir: string;
  /** Generated hosts file (read-only bind onto the rootfs's empty /etc/hosts). */
  hostsFile: string;
  /** Directory holding this sandbox's relay sockets (read-only at /run/ds). */
  socketDir: string;
  /** Data source CA bundle (read-only at /etc/guling/ds-ca.pem). */
  caFile: string;
  /** Spec 046: an HTTP server's tunnel directory (read-only at /run/mcp); absent for stdio (spec unchanged, AC14). */
  tunnelDir?: string;
}

/**
 * A long-running data sandbox (design 4.3): process 1 is data-init, which forwards loopback aliases to the relay sockets,
 * reads the credential pipe once and starts the declared server. `env` is non-secret (the plan's literals with
 * placeholders replaced, platform variables); the credential values never appear here.
 */
export function dataSandboxSpec(id: string, o: { env: Record<string, string>; mounts: DataSandboxMounts; limits?: DataLimits; rootfs?: string }): Record<string, unknown> {
  const env = Object.entries(o.env).toSorted(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`);
  return base(id, [NODE_BIN, DATA_INIT], env, '/', [
    roTmpfs('/tmp'),
    roTmpfs('/dev/shm'),
    ro(o.mounts.pkgDir, '/pkg'),
    ro(o.mounts.hostsFile, '/etc/hosts'),
    ro(o.mounts.socketDir, '/run/ds'),
    ro(o.mounts.caFile, '/etc/guling/ds-ca.pem'),
    ...(o.mounts.tunnelDir === undefined ? [] : [ro(o.mounts.tunnelDir, '/run/mcp')]),
  ], o.limits ?? DATA_SANDBOX_LIMITS, o.rootfs ?? DATA_ROOTFS);
}

/**
 * A one-shot install sandbox (design 4.2): no network, read-only root, the archive read-only at /in, a fresh empty output
 * directory at /out (the only writable path besides a private tmpfs for pnpm's store and HOME).
 */
export function installSandboxSpec(id: string, o: { inDir: string; outDir: string; limits?: DataLimits; rootfs?: string }): Record<string, unknown> {
  return base(id, [NODE_BIN, DATA_INSTALL], ['PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/work/home', 'GULING_INTAKE_DIR=/in', 'GULING_CORE_DIR=/opt/guling/core', 'npm_config_update_notifier=false'], '/', [
    roTmpfs('/dev/shm'),
    { destination: '/tmp', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'nodev', 'noexec', 'size=64m', 'mode=1777'] },
    { destination: '/work', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'nodev', 'size=512m', 'mode=1777'] },
    ro(o.inDir, '/in'),
    { destination: '/out', type: 'bind', source: o.outDir, options: ['rbind', 'rw', 'nosuid', 'nodev'] },
  ], o.limits ?? INSTALL_SANDBOX_LIMITS, o.rootfs ?? DATA_ROOTFS, INSTALL_UID);
}

/**
 * T001 E3: the install sandbox's process runs as uid 0 *inside gVisor* with every capability set empty and
 * no_new_privileges. gVisor's gofer creates files on the writable /out bind as the runner's own user and would otherwise
 * have to chown them to the sandbox user, which the runner container (no CAP_CHOWN) cannot do. Root without capabilities
 * in the sandbox bypasses no permission check; /out is the only writable bind and is a fresh per-job directory.
 */
export const INSTALL_UID = 0;

/** `/etc/hosts` of a data sandbox: localhost plus one loopback alias per registered data source (index order). */
export function hostsFileOf(sources: readonly { index: number; hostname: string }[]): string {
  return ['127.0.0.1 localhost', ...sources.map((s) => `127.0.0.${2 + s.index} ${s.hostname}`), ''].join('\n');
}
