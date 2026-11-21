// External supervisor port (spec 038 design 3a, `docs/04-api/openapi/plugin-supervisor.yaml`): a separate process with its
// own PID and network namespaces observes a plugin runner container or the non-production runtime host from outside.
// Restarts, residue and tenant-pin release are decided only on its Verdict, never on what the observed process reports.

/** `GET /v1/verify`. `runnerInstance` is the inode of the observed container's cgroup directory (changes on restart). */
export interface Verdict {
  clean: boolean;
  processCount: number;
  residualCgroups: number;
  callsDirEmpty: boolean;
  runscStateEmpty: boolean;
  limitsMatch: boolean;
  runnerInstance: string;
  observedAt: string;
  /** Spec 044 design 4.9: data runners only — the names of the per-sandbox child cgroups (the server compares them). */
  sandboxCgroups?: string[];
}

/** Read-only client of one supervisor. Rejects when the supervisor is unreachable or answers anything malformed. */
export interface SupervisorClient {
  verify(): Promise<Verdict>;
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * Strict parse of a supervisor response (fail closed, constitution 4): any missing or mistyped field throws, so a
 * caller can never mistake a partial answer for `clean`. `clean` is additionally re-derived from the individual
 * observations: a supervisor claiming `clean` with residue is treated as malformed.
 */
export function parseVerdict(raw: unknown): Verdict {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('verdict: not an object');
  const r = raw as Record<string, unknown>;
  for (const k of ['clean', 'callsDirEmpty', 'runscStateEmpty', 'limitsMatch'] as const) if (typeof r[k] !== 'boolean') throw new Error(`verdict: ${k} must be a boolean`);
  for (const k of ['processCount', 'residualCgroups'] as const) if (!isCount(r[k])) throw new Error(`verdict: ${k} must be a non-negative integer`);
  if (typeof r.runnerInstance !== 'string' || !/^[0-9A-Za-z._:-]{1,64}$/.test(r.runnerInstance)) throw new Error('verdict: runnerInstance is invalid');
  if (typeof r.observedAt !== 'string' || Number.isNaN(Date.parse(r.observedAt))) throw new Error('verdict: observedAt is invalid');
  const v: Verdict = {
    clean: r.clean as boolean,
    processCount: r.processCount as number,
    residualCgroups: r.residualCgroups as number,
    callsDirEmpty: r.callsDirEmpty as boolean,
    runscStateEmpty: r.runscStateEmpty as boolean,
    limitsMatch: r.limitsMatch as boolean,
    runnerInstance: r.runnerInstance,
    observedAt: r.observedAt,
  };
  if (r.sandboxCgroups !== undefined) {
    if (!Array.isArray(r.sandboxCgroups) || r.sandboxCgroups.length > 256 || r.sandboxCgroups.some((c) => typeof c !== 'string' || !/^[0-9A-Za-z._-]{1,64}$/.test(c))) throw new Error('verdict: sandboxCgroups is invalid');
    v.sandboxCgroups = [...(r.sandboxCgroups as string[])];
  }
  if (v.clean && (v.residualCgroups > 0 || !v.callsDirEmpty || !v.runscStateEmpty || !v.limitsMatch)) throw new Error('verdict: clean contradicts the observations');
  return v;
}
