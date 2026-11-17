// Kernel probes of the personal host launcher (spec 039 design 3.1 step 2, AC15). The form is `production` only when
// user namespaces are in use, Yama restricts ptrace and the cgroup2 mount has nsdelegate. `PERSONAL_FORM=dev` may only
// lower the form; no environment value raises it.
import { hasNsDelegate } from './cgroup.ts';

export interface KernelChecks {
  userns: boolean;
  yama: boolean;
  nsdelegate: boolean;
}
export type HostForm = 'dev' | 'production';

export interface ProbeSources {
  /** `/proc/self/uid_map`. */
  uidMap: string;
  /** `/proc/sys/kernel/yama/ptrace_scope`, or undefined when absent. */
  ptraceScope: string | undefined;
  /** `/proc/self/mountinfo`. */
  mountInfo: string;
}

/** An identity map (`0 0 4294967295`) means the container root is the host root: no user namespace. */
export function inUserNamespace(uidMap: string): boolean {
  const lines = uidMap.trim().split('\n').map((l) => l.trim().split(/\s+/)).filter((f) => f.length === 3);
  if (lines.length === 0) return false;
  return !(lines.length === 1 && lines[0]![0] === '0' && lines[0]![1] === '0' && lines[0]![2] === '4294967295');
}

export function kernelChecks(s: ProbeSources): KernelChecks {
  const scope = s.ptraceScope?.trim();
  return { userns: inUserNamespace(s.uidMap), yama: scope === '1' || scope === '2' || scope === '3', nsdelegate: hasNsDelegate(s.mountInfo) };
}

export function hostForm(checks: KernelChecks, envForm: string | undefined): HostForm {
  if (envForm === 'dev') return 'dev';
  return checks.userns && checks.yama && checks.nsdelegate ? 'production' : 'dev';
}
