// runsc self-check (spec 038 design 3, startup step 5): runsc version equals the lock, and one probe sandbox from
// the same OCI spec confirms loopback only, uid 65534, read-only root, /tmp and /dev/shm not writable, per-sandbox
// cgroup limits in force, and a top-level `/` listing equal to the set registered at image build time with none of
// the forbidden paths present (review L8).

/** Outcome of the probe sandbox, structurally the plugin runner's `SandboxOutcome`. */
export type ProbeOutcome = { ok: true; response: unknown } | { ok: false; reason: string };
export interface ProbeRunOptions {
  probe: true;
  timeoutMs: number;
  beforeInput: (id: string) => Promise<void>;
}
/** Plugin runner probe expectations (spec 038): directories that must not be writable in the sandbox. */
export const PLUGIN_PROBE_WRITE_DIRS = ['/', '/tmp', '/dev/shm', '/dev', '/plugin', '/opt/app', '/opt/app/compile-cache'] as const;

export interface ProbeReport {
  uid?: unknown;
  gid?: unknown;
  interfaces?: unknown;
  root?: unknown;
  writes?: unknown;
  present?: unknown;
}

const same = (a: unknown, b: readonly string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

export function probeProblems(report: ProbeReport, expectedRoot: readonly string[], cgroup: Record<string, string>, expectedCgroup: Readonly<Record<string, string>>, writeDirs: readonly string[] = PLUGIN_PROBE_WRITE_DIRS): string[] {
  const out: string[] = [];
  if (report.uid !== 65534 || report.gid !== 65534) out.push('sandbox uid/gid is not 65534');
  if (!same(report.interfaces, ['lo'])) out.push('sandbox has interfaces other than lo');
  if (!same(report.root, expectedRoot.toSorted())) out.push('sandbox root listing differs from the registered set');
  const writes = (report.writes ?? {}) as Record<string, unknown>;
  for (const dir of writeDirs) if (writes[dir] === undefined || writes[dir] === 'writable') out.push(`${dir} is writable in the sandbox`);
  if (!Array.isArray(report.present) || report.present.length > 0) out.push('forbidden paths visible in the sandbox');
  for (const [file, want] of Object.entries(expectedCgroup)) if (cgroup[file] !== want) out.push(`sandbox ${file} is ${cgroup[file] ?? 'missing'} (want ${want})`);
  return out;
}

export interface SelfCheckDeps {
  runscVersion(): Promise<string>;
  lockedVersion: string;
  expectedRoot: readonly string[];
  expectedCgroup: Readonly<Record<string, string>>;
  writeDirs?: readonly string[];
  run(request: unknown, options: ProbeRunOptions): Promise<ProbeOutcome>;
  /** Reads the per-sandbox cgroup files of a live sandbox (waits for runsc to create them). */
  readSandboxCgroup(callId: string): Promise<Record<string, string>>;
}

/** `runsc --version` prints `runsc version release-20261102.0` on its first line. */
export function versionMatches(output: string, locked: string): boolean {
  const first = output.split('\n')[0]?.trim() ?? '';
  return first === `runsc version ${locked}`;
}

export async function runscSelfCheck(deps: SelfCheckDeps): Promise<{ ok: boolean; problems: string[] }> {
  let version = '';
  try {
    version = await deps.runscVersion();
  } catch {
    // reported below
  }
  if (!versionMatches(version, deps.lockedVersion)) return { ok: false, problems: [`runsc version mismatch (want ${deps.lockedVersion})`] };
  let cgroup: Record<string, string> = {};
  const outcome = await deps.run({ op: 'probe' }, {
    probe: true,
    timeoutMs: 20_000,
    beforeInput: async (id) => {
      cgroup = await deps.readSandboxCgroup(id);
    },
  });
  if (!outcome.ok) return { ok: false, problems: [`probe sandbox failed (${outcome.reason})`] };
  const problems = probeProblems(outcome.response as ProbeReport, deps.expectedRoot, cgroup, deps.expectedCgroup, deps.writeDirs);
  return { ok: problems.length === 0, problems };
}
