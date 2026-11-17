// Residue check and privilege-dropped cleanup helper (spec 038 design 3 "清场", N1; review L4).
// Before and after every call: `runsc list` is empty, no per-call cgroup exists and the container's process table
// holds nothing but PID 1 (init), the runner itself and a running cleanup helper — regardless of uid.
import type { ChildProcess, SpawnOptions } from 'node:child_process';

export interface Residue {
  clean: boolean;
  sandboxes: string[];
  cgroups: string[];
  processes: number[];
}

export interface ResidueProbe {
  /** `runsc list -quiet` ids (throws if runsc cannot be asked: treated as residue). */
  runscList(): Promise<string[]>;
  /** Per-call cgroup directories under `guling-plugin/`. */
  sandboxCgroups(): string[];
  /** Every numeric entry of /proc. */
  pids(): number[];
  selfPid: number;
  /** Cleanup helpers currently running (excluded from the scan). */
  helperPids(): ReadonlySet<number>;
}

export async function checkResidue(probe: ResidueProbe): Promise<Residue> {
  let sandboxes: string[];
  try {
    sandboxes = await probe.runscList();
  } catch {
    sandboxes = ['<runsc list failed>'];
  }
  let cgroups: string[];
  try {
    cgroups = probe.sandboxCgroups();
  } catch {
    cgroups = ['<unreadable>'];
  }
  const helpers = probe.helperPids();
  const processes = probe.pids().filter((pid) => pid !== 1 && pid !== probe.selfPid && !helpers.has(pid));
  return { clean: sandboxes.length === 0 && cgroups.length === 0 && processes.length === 0, sandboxes, cgroups, processes };
}

/**
 * Post-call: processes of the sandbox that was just deleted (runsc, gofer, Sentry) may still be exiting on a loaded
 * host. Re-check a few times over ~1 s; whatever is still there after that is residue. (Pre-call checks are not
 * settled: anything present before a call refuses it at once.)
 */
export async function settledResidue(probe: ResidueProbe, attempts = 5, intervalMs = 200, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<Residue> {
  let r = await checkResidue(probe);
  for (let i = 1; i < attempts && !r.clean; i++) {
    await sleep(intervalMs);
    r = await checkResidue(probe);
  }
  return r;
}

export const SANDBOX_UID = 65534;
export const HELPER_WAIT_MS = 2_000;

/**
 * The helper drops to uid/gid 65534 itself (setgroups([]) first) and signals every process of that uid. Fixed code,
 * no input: the runner has no CAP_KILL, so it cannot signal uid 65534 processes directly (E1: EPERM).
 */
export const KILL_HELPER_SOURCE = [
  "'use strict';",
  'try {',
  '  process.setgroups([]);',
  `  process.setgid(${SANDBOX_UID});`,
  `  process.setuid(${SANDBOX_UID});`,
  "  process.kill(-1, 'SIGKILL');",
  '} catch {}',
  'process.exit(0);',
].join('\n');

export type SpawnFn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface KillHelperDeps {
  spawn: SpawnFn;
  nodePath: string;
  /** Registers the helper's pid while it runs, so the residue scan does not count it. */
  helpers: Set<number>;
  waitMs?: number;
}

/**
 * Runs the helper with an empty environment, all stdio ignored and no inherited descriptors, and waits at most
 * `waitMs`. Resolves to whether it exited in time; the caller exits afterwards either way.
 */
export async function runKillHelper(deps: KillHelperDeps): Promise<boolean> {
  let child: ChildProcess;
  try {
    child = deps.spawn(deps.nodePath, ['-e', KILL_HELPER_SOURCE], {
      env: {},
      stdio: ['ignore', 'ignore', 'ignore'],
      cwd: '/',
      detached: false,
      windowsHide: true,
    });
  } catch {
    return false;
  }
  const pid = child.pid;
  if (pid !== undefined) deps.helpers.add(pid);
  try {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        resolve(false);
      }, deps.waitMs ?? HELPER_WAIT_MS);
      child.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  } finally {
    if (pid !== undefined) deps.helpers.delete(pid);
  }
}
