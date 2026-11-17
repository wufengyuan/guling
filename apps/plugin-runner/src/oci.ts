// OCI runtime spec for one plugin sandbox (spec 038 design 3 "OCI 规格", T001 revision 4/6). Content is locked by
// oci.test.ts. No network namespace content, dedicated read-only sandbox root, uid 65534, no capabilities,
// per-sandbox cgroup, explicit read-only tmpfs on /tmp and /dev/shm, no oomScoreAdj (choom sets it instead).
import { SANDBOX_PARENT } from '@guling/gvisor';
import { assertCallId } from '@guling/gvisor';

export const SANDBOX_ROOTFS = '/opt/plugin-sandbox/rootfs';
export const SANDBOX_UID = 65534;

export const SANDBOX_LIMITS = {
  /** 256 MiB; swap equal to memory, i.e. memory.swap.max 0. */
  memoryBytes: 256 * 1024 * 1024,
  pids: 64,
  /** 1 core. */
  cpuQuota: 100_000,
  cpuPeriod: 100_000,
} as const;

/** What the runner reads back from the per-sandbox cgroup (self-check). */
export const EXPECTED_SANDBOX_CGROUP = {
  'memory.max': String(SANDBOX_LIMITS.memoryBytes),
  'memory.swap.max': '0',
  'pids.max': String(SANDBOX_LIMITS.pids),
  'cpu.max': `${SANDBOX_LIMITS.cpuQuota} ${SANDBOX_LIMITS.cpuPeriod}`,
} as const;

export const NODE_BIN = '/usr/local/bin/node';
/** The plugin process: the same arguments are used to warm the compile cache at image build time. */
export const SANDBOX_NODE_ARGS = [
  NODE_BIN,
  '--permission',
  '--allow-fs-read=/opt/app',
  '--allow-fs-read=/plugin',
  // Node's permission model skips NODE_COMPILE_CACHE entirely unless the cache directory is also writable by
  // permission; the directory sits on the read-only sandbox root, so real writes still fail (EROFS) and the
  // plugin cannot reach `fs` anyway (hooks).
  '--allow-fs-write=/opt/app/compile-cache',
  '--disallow-code-generation-from-strings',
  '--import',
  '/opt/app/sandbox/hooks.js',
  '/opt/app/sandbox/child.js',
] as const;
/** Self-check probe: same spec, only the script differs (it needs to list `/`, so no permission model). */
export const PROBE_NODE_ARGS = [NODE_BIN, '/opt/app/sandbox/probe.js'] as const;

export const COMPILE_CACHE_DIR = '/opt/app/compile-cache';

export interface OciOptions {
  /** Host path of the loaded bundle (mounted read-only at /plugin). */
  pluginSource: string;
  rootfs?: string;
  /** Crypto suite name handed to the plugin (design: env has only GULING_CRYPTO and NODE_COMPILE_CACHE). */
  crypto?: string;
  probe?: boolean;
}

const readOnlyTmpfs = (destination: string) => ({
  destination,
  type: 'tmpfs',
  source: 'tmpfs',
  options: ['ro', 'nosuid', 'nodev', 'noexec', 'size=64k', 'mode=1777'],
});

export function ociSpec(callId: string, options: OciOptions): Record<string, unknown> {
  assertCallId(callId);
  return {
    ociVersion: '1.0.2',
    process: {
      terminal: false,
      user: { uid: SANDBOX_UID, gid: SANDBOX_UID, additionalGids: [] },
      args: [...(options.probe === true ? PROBE_NODE_ARGS : SANDBOX_NODE_ARGS)],
      env: [`GULING_CRYPTO=${options.crypto ?? 'intl'}`, `NODE_COMPILE_CACHE=${COMPILE_CACHE_DIR}`],
      cwd: '/',
      capabilities: { bounding: [], effective: [], inheritable: [], permitted: [], ambient: [] },
      rlimits: [
        { type: 'RLIMIT_NOFILE', hard: 256, soft: 256 },
        { type: 'RLIMIT_CORE', hard: 0, soft: 0 },
      ],
      noNewPrivileges: true,
    },
    root: { path: options.rootfs ?? SANDBOX_ROOTFS, readonly: true },
    hostname: 'plugin',
    mounts: [
      { destination: '/proc', type: 'proc', source: 'proc' },
      { destination: '/dev', type: 'tmpfs', source: 'tmpfs', options: ['nosuid', 'strictatime', 'mode=755', 'size=64k'] },
      { destination: '/sys', type: 'sysfs', source: 'sysfs', options: ['nosuid', 'noexec', 'nodev', 'ro'] },
      // Without these runsc mounts a writable /tmp by itself (E1).
      readOnlyTmpfs('/tmp'),
      readOnlyTmpfs('/dev/shm'),
      { destination: '/plugin', type: 'bind', source: options.pluginSource, options: ['rbind', 'ro', 'nosuid', 'nodev'] },
    ],
    linux: {
      namespaces: [{ type: 'pid' }, { type: 'ipc' }, { type: 'uts' }, { type: 'mount' }, { type: 'network' }],
      cgroupsPath: `/${SANDBOX_PARENT}/${callId}`,
      resources: {
        memory: { limit: SANDBOX_LIMITS.memoryBytes, swap: SANDBOX_LIMITS.memoryBytes },
        pids: { limit: SANDBOX_LIMITS.pids },
        cpu: { quota: SANDBOX_LIMITS.cpuQuota, period: SANDBOX_LIMITS.cpuPeriod },
      },
      maskedPaths: ['/proc/kcore', '/proc/keys', '/proc/timer_list', '/sys/firmware'],
      readonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
    },
  };
}
