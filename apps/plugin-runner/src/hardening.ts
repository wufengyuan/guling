// Runtime hardening self-check (spec 038 design 3, startup step 3; review M1). Runs before the runsc self-check:
// the runner must be under a seccomp filter with no-new-privs and exactly the 4 capabilities runsc needs, and the
// canary proves the filter is the custom profile (PTRACE_PEEKDATA is refused only by that profile).

/** CAP_SETGID (6) | CAP_SETUID (7) | CAP_SYS_CHROOT (18) | CAP_SYS_ADMIN (21). */
export const RUNNER_CAP_MASK = '00000000002400c0';

export interface ProcStatus {
  seccomp: string;
  noNewPrivs: string;
  capEff: string;
  capBnd: string;
}

export function parseProcStatus(text: string): ProcStatus {
  const pick = (key: string) => new RegExp(`^${key}:\\s*(\\S*)`, 'm').exec(text)?.[1] ?? '';
  return { seccomp: pick('Seccomp'), noNewPrivs: pick('NoNewPrivs'), capEff: pick('CapEff'), capBnd: pick('CapBnd') };
}

export interface CanaryResult {
  code: number | null;
  stdout: string;
}

export function hardeningProblems(status: ProcStatus, canary: CanaryResult): string[] {
  const out: string[] = [];
  if (status.seccomp !== '2') out.push(`seccomp mode ${status.seccomp || 'missing'} (want 2)`);
  if (status.noNewPrivs !== '1') out.push('no-new-privileges not set');
  if (status.capEff !== RUNNER_CAP_MASK) out.push(`CapEff ${status.capEff || 'missing'} (want ${RUNNER_CAP_MASK})`);
  if (status.capBnd !== RUNNER_CAP_MASK) out.push(`CapBnd ${status.capBnd || 'missing'} (want ${RUNNER_CAP_MASK})`);
  if (canary.code !== 0 || canary.stdout.trim() !== 'EPERM') out.push(`seccomp canary did not get EPERM (${canary.stdout.trim().slice(0, 40) || `exit ${canary.code}`})`);
  return out;
}

export interface HardeningDeps {
  readStatus(): string;
  runCanary(): Promise<CanaryResult>;
}

export async function checkHardening(deps: HardeningDeps): Promise<{ ok: boolean; problems: string[] }> {
  let status: ProcStatus;
  let canary: CanaryResult;
  try {
    status = parseProcStatus(deps.readStatus());
  } catch {
    return { ok: false, problems: ['cannot read /proc/self/status'] };
  }
  try {
    canary = await deps.runCanary();
  } catch {
    canary = { code: null, stdout: '' };
  }
  const problems = hardeningProblems(status, canary);
  return { ok: problems.length === 0, problems };
}
