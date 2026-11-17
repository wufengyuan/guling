// Startup steps 3–5 (spec 038 design 3): hardening self-check → cgroup delegation → runsc self-check. The first
// failing step makes `/state.sandbox` 'unavailable' (no load is accepted) and later steps are skipped.
import type { DelegationResult } from '@guling/gvisor';
import type { SandboxStatus } from './runner.ts';

export interface StartupDeps {
  hardening(): Promise<{ ok: boolean; problems: string[] }>;
  delegate(): DelegationResult;
  selfCheck(): Promise<{ ok: boolean; problems: string[] }>;
  log(event: string, data?: Record<string, unknown>): void;
}

export async function startupSandboxStatus(deps: StartupDeps): Promise<SandboxStatus> {
  try {
    const hardening = await deps.hardening();
    if (!hardening.ok) {
      deps.log('plugin.runner-unavailable', { step: 'hardening', problems: hardening.problems });
      return 'unavailable';
    }
    const delegation = deps.delegate();
    if (!delegation.ok) {
      deps.log('plugin.runner-unavailable', { step: 'cgroup', reason: delegation.reason });
      return 'unavailable';
    }
    const check = await deps.selfCheck();
    if (!check.ok) {
      deps.log('plugin.runner-unavailable', { step: 'runsc', problems: check.problems });
      return 'unavailable';
    }
    return 'gvisor';
  } catch (error) {
    deps.log('plugin.runner-unavailable', { step: 'startup', code: (error as NodeJS.ErrnoException).code ?? 'error' });
    return 'unavailable';
  }
}
