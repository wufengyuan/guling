// External supervisor (spec 038 design 3a; spec 034 design 4.2, form A). Runs in its own container (own PID and
// network namespaces, uid 10002, no capabilities) and observes the runner only from outside: the read-only bound
// per-runner cgroup slice and (plugin mode) the two state volumes. Nothing the runner reports is used.
//
// Modes:
//   plugin  – a plugin-runner container: baseline 2 processes (init + runner in `runner/`), per-call cgroups under
//             `guling-plugin/`, call and runsc state volumes must be empty (only a top-level 0-byte regular file
//             `null-netns` is tolerated in the runsc state volume).
//   host    – `runtime-dsh-np` (design 3a "非生产运行时宿主"): baseline = runtime-host processes only, no child
//             cgroups, no volumes.
//   personal – a personal runtime host (spec 039): the launcher delegates `launcher/` (launcher + host process) and
//             `guling-personal/` (one cgroup per sandbox); clean = baseline processes and no sandbox cgroup.
import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export type SupervisorMode = 'plugin' | 'host' | 'personal' | 'data';

export interface CgroupLimits {
  'memory.max': string;
  'memory.swap.max': string;
  'pids.max': string;
  'cpu.max': string;
}
export const LIMIT_FILES = ['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max'] as const;

export interface SupervisorConfig {
  mode: SupervisorMode;
  /** Read-only bind of the runner's own `cgroup_parent` slice (exactly one container cgroup below it). */
  sliceDir: string;
  /** plugin mode: read-only mounts of the runner's call and runsc state volumes. */
  callsDir?: string;
  runscDir?: string;
  /** Process count of a clean, idle container (plugin: 2). */
  baseline: number;
  /** Configured container limits; the runner could relax its own after remounting cgroupfs read-write. */
  limits: CgroupLimits;
}

export interface Verdict {
  clean: boolean;
  processCount: number;
  residualCgroups: string[];
  callsDirEmpty: boolean;
  runscStateEmpty: boolean;
  limitsMatch: boolean;
  /** Inode number of the container cgroup directory: changes on every container restart. */
  runnerInstance: string | null;
  observedAt: string;
  /** Spec 044 (data mode only): per-sandbox child cgroups under `guling-data/` (the server compares them with its set). */
  sandboxCgroups?: string[];
}

export const SANDBOX_PARENT = 'guling-plugin';
export const RUNNER_LEAF = 'runner';
export const DATA_SANDBOX_PARENT = 'guling-data';
const LAYOUT: Partial<Record<SupervisorMode, { leaf: string; parent: string }>> = { plugin: { leaf: RUNNER_LEAF, parent: SANDBOX_PARENT }, personal: { leaf: 'launcher', parent: 'guling-personal' }, data: { leaf: RUNNER_LEAF, parent: DATA_SANDBOX_PARENT } };
export const NULL_NETNS = 'null-netns';

const lines = (path: string) => readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '').length;

/** Processes in a cgroup subtree, counted recursively (after delegation no process sits in the root). */
export function countProcesses(dir: string): number {
  let n = lines(join(dir, 'cgroup.procs'));
  for (const d of readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) n += countProcesses(join(dir, d.name));
  return n;
}

/** Child cgroups that should not exist: per-call cgroups, or any unexpected directory. */
export function residualCgroups(containerDir: string, mode: SupervisorMode): string[] {
  const out: string[] = [];
  for (const d of readdirSync(containerDir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const layout = LAYOUT[mode];
    if (layout !== undefined && (d.name === layout.leaf || d.name === layout.parent)) {
      for (const k of readdirSync(join(containerDir, d.name), { withFileTypes: true })) if (k.isDirectory()) out.push(`${d.name}/${k.name}`);
      continue;
    }
    out.push(d.name);
  }
  return out.toSorted();
}

export function dirEmpty(dir: string): boolean {
  return readdirSync(dir).length === 0;
}

/** The runsc state volume is clean when it holds nothing but a top-level, 0-byte regular file named `null-netns`. */
export function runscStateClean(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    if (name !== NULL_NETNS) return false;
    const st = lstatSync(join(dir, name));
    if (!st.isFile() || st.size !== 0) return false;
  }
  return true;
}

export function limitsMatch(containerDir: string, limits: CgroupLimits): boolean {
  return LIMIT_FILES.every((f) => readFileSync(join(containerDir, f), 'utf8').trim() === limits[f]);
}

const attempt = <T>(f: () => T, fallback: T): T => {
  try {
    return f();
  } catch {
    return fallback;
  }
};

export function verify(config: SupervisorConfig, now = new Date()): Verdict {
  const observedAt = now.toISOString();
  const fail = (partial: Partial<Verdict> = {}): Verdict => ({
    clean: false,
    processCount: -1,
    residualCgroups: [],
    callsDirEmpty: false,
    runscStateEmpty: false,
    limitsMatch: false,
    runnerInstance: null,
    observedAt,
    ...partial,
  });
  const kids = attempt(() => readdirSync(config.sliceDir, { withFileTypes: true }).filter((d) => d.isDirectory()), undefined);
  // Exactly one container cgroup below the runner's own slice; anything else cannot be judged.
  if (kids === undefined || kids.length !== 1) return fail();
  const containerDir = join(config.sliceDir, kids[0]!.name);
  const runnerInstance = attempt(() => String(statSync(containerDir, { bigint: true }).ino), null);
  const processCount = attempt(() => countProcesses(containerDir), -1);
  const residual = attempt(() => residualCgroups(containerDir, config.mode), ['<unreadable>']);
  const limitsOk = attempt(() => limitsMatch(containerDir, config.limits), false);
  const callsDirEmpty = config.mode !== 'plugin' ? true : config.callsDir !== undefined && attempt(() => dirEmpty(config.callsDir!), false);
  const runscStateEmpty = config.mode !== 'plugin' ? true : config.runscDir !== undefined && attempt(() => runscStateClean(config.runscDir!), false);
  if (config.mode === 'data') {
    // Spec 044 design 4.9: long-running sandboxes are normal. Their child cgroups are reported (the server compares them
    // with its known set); processes are counted outside any sandbox cgroup; anything else below the container is residue.
    const sandboxDir = join(containerDir, DATA_SANDBOX_PARENT);
    const sandboxCgroups = attempt(() => readdirSync(sandboxDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).toSorted(), ['<unreadable>']);
    const inSandboxes = attempt(() => sandboxCgroups.reduce((n, name) => n + countProcesses(join(sandboxDir, name)), 0), Number.NaN);
    const outside = Number.isNaN(inSandboxes) || processCount < 0 ? -1 : processCount - inSandboxes;
    const unexpected = residual.filter((r) => !r.startsWith(`${DATA_SANDBOX_PARENT}/`));
    // Each sandbox's `runsc run` controller stays in the runner's cgroup (it holds the sandbox's stdio): one per sandbox
    // cgroup at most; anything more outside a sandbox cgroup is residue.
    const cleanData = runnerInstance !== null && outside >= config.baseline && outside <= config.baseline + sandboxCgroups.length && unexpected.length === 0 && limitsOk && !sandboxCgroups.includes('<unreadable>');
    return { clean: cleanData, processCount: outside, residualCgroups: unexpected, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: limitsOk, runnerInstance, observedAt, sandboxCgroups };
  }
  const clean = runnerInstance !== null && processCount === config.baseline && residual.length === 0 && callsDirEmpty && runscStateEmpty && limitsOk;
  return { clean, processCount, residualCgroups: residual, callsDirEmpty, runscStateEmpty, limitsMatch: limitsOk, runnerInstance, observedAt };
}

export class SupervisorConfigError extends Error {
  readonly code = 'supervisor-config-invalid';
}

/** From the environment; anything missing or malformed is a configuration error (exit 78). */
export function supervisorConfigFromEnv(env: Record<string, string | undefined>): SupervisorConfig {
  const mode = env.SUP_MODE ?? 'plugin';
  if (mode !== 'plugin' && mode !== 'host' && mode !== 'personal' && mode !== 'data') throw new SupervisorConfigError('SUP_MODE must be plugin, host, personal or data');
  const need = (name: string) => {
    const v = env[name];
    if (v === undefined || v.trim() === '') throw new SupervisorConfigError(`${name} is required`);
    return v.trim();
  };
  const baseline = Number(env.SUP_BASELINE ?? (mode === 'plugin' || mode === 'data' ? '2' : ''));
  if (!Number.isInteger(baseline) || baseline < 1) throw new SupervisorConfigError('SUP_BASELINE must be a positive integer');
  const limits: CgroupLimits = {
    'memory.max': need('SUP_EXPECT_MEMORY_MAX'),
    'memory.swap.max': need('SUP_EXPECT_SWAP_MAX'),
    'pids.max': need('SUP_EXPECT_PIDS_MAX'),
    'cpu.max': need('SUP_EXPECT_CPU_MAX'),
  };
  const config: SupervisorConfig = { mode, sliceDir: env.SUP_SLICE_DIR ?? '/obs/slice', baseline, limits };
  if (mode === 'plugin') {
    config.callsDir = env.SUP_CALLS_DIR ?? '/obs/calls';
    config.runscDir = env.SUP_RUNSC_DIR ?? '/obs/runsc';
  }
  return config;
}
