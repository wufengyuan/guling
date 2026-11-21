// Supervisor verdicts of a data runner (spec 044 design 4.9; plugin-supervisor.yaml): only the external supervisor's
// observation decides; the runner's own state is diagnostics. Unreachable → unavailable (every data mount of the tenant
// refuses `data-plugin-unavailable`); a changed container instance → restarted (rebuild every sandbox from the database);
// an unknown per-sandbox cgroup, mismatched limits or extra processes → residue (stop using, recycle).
export interface SupervisorVerdict {
  clean: boolean;
  processCount: number;
  residualCgroups: number;
  limitsMatch: boolean;
  runnerInstance: string;
  sandboxCgroups?: string[];
}

export type DataRunnerVerdict = 'ok' | 'restarted' | 'residue' | 'unavailable';

/**
 * `known`: sandbox keys the server has in state starting / ready (or draining) for this runner; `lastInstance`: the
 * `runnerInstance` recorded at the previous observation (undefined on the first one).
 */
export function dataRunnerVerdict(v: SupervisorVerdict | undefined, known: ReadonlySet<string>, lastInstance: string | undefined): DataRunnerVerdict {
  if (v === undefined || typeof v !== 'object' || typeof v.runnerInstance !== 'string' || !Array.isArray(v.sandboxCgroups)) return 'unavailable';
  if (lastInstance !== undefined && v.runnerInstance !== lastInstance) return 'restarted';
  const unknown = v.sandboxCgroups.filter((c) => !/^d[0-9a-f]{16}$/.test(c) || !known.has(c));
  if (unknown.length > 0 || v.residualCgroups > 0 || v.limitsMatch !== true || v.clean !== true) return 'residue';
  return 'ok';
}
