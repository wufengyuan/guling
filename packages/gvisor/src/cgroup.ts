// cgroup v2 delegation inside the runner container (spec 038 design 3, startup step 4; E1, review M3).
// The container runs with `cgroup: private`; the runner remounts its namespace root read-write, proves it still
// cannot widen its own limits (nsdelegate, or EPERM writing the root memory.max), moves every process into the
// leaf `runner/` and enables memory/pids/cpu for per-sandbox cgroups under `guling-plugin/`.

export const CGROUP_ROOT = '/sys/fs/cgroup';
export const SANDBOX_PARENT = 'guling-plugin';
export const RUNNER_LEAF = 'runner';
const CONTROLLERS = ['memory', 'pids', 'cpu'];

export interface CgroupOps {
  remountReadWrite(root: string): void;
  mountInfo(): string;
  readFile(path: string): string;
  writeFile(path: string, data: string): void;
  mkdir(path: string): void;
}

export type DelegationResult = { ok: true; rootLimitsWritable?: boolean } | { ok: false; reason: string };

/**
 * `strict` (default): the runner must not be able to rewrite its own container limits (nsdelegate, or EPERM).
 * `supervised`: tolerated for the trial class on hosts whose cgroup2 mount lacks nsdelegate (Docker Desktop):
 * the external supervisor's `limitsMatch` is then the only control on the container limits. Never for production.
 */
export type RootLimitsMode = 'strict' | 'supervised';

export function parseRootLimitsMode(value: string | undefined, runnerClass: string): RootLimitsMode | undefined {
  if (value === undefined || value === '' || value === 'strict') return 'strict';
  if (value === 'supervised' && runnerClass === 'trial') return 'supervised';
  return undefined;
}

/** True when the cgroup2 mount at `root` carries the `nsdelegate` option. */
export function hasNsDelegate(mountInfo: string, root = CGROUP_ROOT): boolean {
  for (const line of mountInfo.split('\n')) {
    const [left, right] = line.split(' - ');
    if (left === undefined || right === undefined) continue;
    const fields = left.split(' ');
    const [fsType, , superOptions = ''] = right.split(' ');
    if (fields[4] !== root || fsType !== 'cgroup2') continue;
    if (`${fields[5] ?? ''},${superOptions}`.split(',').includes('nsdelegate')) return true;
  }
  return false;
}

const errCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? 'error';

export interface DelegationLayout {
  /** Parent of the per-sandbox cgroups (`guling-plugin`, `guling-personal`). */
  parent: string;
  /** Leaf every existing process moves into (`runner`, `launcher`). */
  leaf: string;
}

export const PLUGIN_LAYOUT: DelegationLayout = { parent: SANDBOX_PARENT, leaf: RUNNER_LEAF };

export function delegateCgroups(ops: CgroupOps, root = CGROUP_ROOT, mode: RootLimitsMode = 'strict', layout: DelegationLayout = PLUGIN_LAYOUT): DelegationResult {
  let rootLimitsWritable = false;
  try {
    ops.remountReadWrite(root);
  } catch (error) {
    return { ok: false, reason: `remount failed (${errCode(error)})` };
  }
  // The runner must not be able to relax its own container limits after the remount.
  if (!hasNsDelegate(ops.mountInfo(), root)) {
    let current: string;
    try {
      current = ops.readFile(`${root}/memory.max`).trim();
    } catch (error) {
      return { ok: false, reason: `cannot read root memory.max (${errCode(error)})` };
    }
    try {
      ops.writeFile(`${root}/memory.max`, current);
      if (mode !== 'supervised') return { ok: false, reason: 'runner can rewrite its own memory.max' };
      rootLimitsWritable = true;
    } catch (error) {
      if (errCode(error) !== 'EPERM') return { ok: false, reason: `unexpected error writing memory.max (${errCode(error)})` };
    }
  }
  try {
    ops.mkdir(`${root}/${layout.leaf}`);
    // cgroup v2 "no internal processes": every process leaves the root before controllers are enabled below it.
    for (const pid of ops.readFile(`${root}/cgroup.procs`).split('\n').map((s) => s.trim()).filter(Boolean)) {
      ops.writeFile(`${root}/${layout.leaf}/cgroup.procs`, pid);
    }
    if (ops.readFile(`${root}/cgroup.procs`).trim() !== '') return { ok: false, reason: 'processes left in the namespace root' };
    const enable = CONTROLLERS.map((c) => `+${c}`).join(' ');
    ops.writeFile(`${root}/cgroup.subtree_control`, enable);
    ops.mkdir(`${root}/${layout.parent}`);
    ops.writeFile(`${root}/${layout.parent}/cgroup.subtree_control`, enable);
    for (const dir of [root, `${root}/${layout.parent}`]) {
      const enabled = ops.readFile(`${dir}/cgroup.subtree_control`).trim().split(/\s+/);
      if (!CONTROLLERS.every((c) => enabled.includes(c))) return { ok: false, reason: `controllers not enabled in ${dir}` };
    }
  } catch (error) {
    return { ok: false, reason: `delegation failed (${errCode(error)})` };
  }
  return rootLimitsWritable ? { ok: true, rootLimitsWritable } : { ok: true };
}
