// Generates the plugin-runner seccomp allowlist (spec 038 design 3 "外层定制 seccomp 允许清单"; derived from the E1
// prototype `experiments/plugins-6.4/gen-seccomp.ts`). Writes `image/seccomp-plugin-runner.json` and the identical
// compose copy `deploy/compose/seccomp/plugin-runner.json`.
//
//   node apps/plugin-runner/image/gen-seccomp.ts            # regenerate both files
//   node apps/plugin-runner/image/gen-seccomp.ts --check    # fail if either committed file differs
//
// Input: moby's default profile at a pinned commit, verified by SHA-256 (downloaded to .tmp/ on first use).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MOBY_PROFILE = {
  url: 'https://raw.githubusercontent.com/moby/profiles/f862455628f78f84c937e967e4a03902fb1dee11/seccomp/default.json',
  sha256: '3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406',
} as const;

/** Capabilities the runner keeps (design 3: E1 found these 4 to be the minimum for `runsc run`). */
export const RUNNER_CAPS = ['CAP_SYS_ADMIN', 'CAP_SETUID', 'CAP_SETGID', 'CAP_SYS_CHROOT'] as const;
/** Spec 039 design 11: the personal host launcher keeps 6 (T001: no syscall beyond the runner's set is needed). */
export const LAUNCHER_CAPS = [...RUNNER_CAPS, 'CAP_CHOWN', 'CAP_DAC_OVERRIDE'] as const;

/** Spec 034 design 4.1 (C1) explicit deny list. `ptrace` is the documented exception, allowed only per request. */
export const EXPLICIT_DENY = [
  'bpf', 'perf_event_open', 'keyctl', 'add_key', 'request_key', 'userfaultfd',
  'io_uring_setup', 'io_uring_enter', 'io_uring_register',
  'init_module', 'finit_module', 'delete_module', 'kexec_load', 'kexec_file_load',
  'open_by_handle_at', 'name_to_handle_at', 'process_vm_readv', 'process_vm_writev', 'pidfd_getfd',
  'fsopen', 'fsconfig', 'fsmount', 'move_mount', 'open_tree', 'mount_setattr', 'fspick',
  'reboot', 'swapon', 'swapoff', 'acct', 'quotactl', 'quotactl_fd', 'lookup_dcookie',
  'ptrace', 'kcmp', 'process_madvise',
] as const;

/** systrap needs these ptrace requests (E1: bisected from 16 candidates). */
export const PTRACE_REQUESTS = {
  PTRACE_ATTACH: 16,
  PTRACE_DETACH: 17,
  PTRACE_CONT: 7,
  PTRACE_SETOPTIONS: 0x4200,
  PTRACE_GETREGSET: 0x4204,
  PTRACE_SETREGSET: 0x4205,
  PTRACE_SETSIGMASK: 0x420b,
} as const;

interface MobyRule {
  names: string[];
  action: string;
  args?: unknown[];
  includes?: { caps?: string[]; arches?: string[]; minKernel?: string };
  excludes?: { caps?: string[]; arches?: string[] };
  errnoRet?: number;
}
export interface SeccompRule {
  names: string[];
  action: string;
  args?: { index: number; value: number; valueTwo: number; op: string }[];
  includes?: { arches?: string[]; minKernel?: string };
  excludes?: { arches?: string[] };
  errnoRet?: number;
  comment?: string;
}
export interface SeccompProfile {
  defaultAction: string;
  defaultErrnoRet: number;
  archMap: unknown;
  syscalls: SeccompRule[];
}

export function generateProfile(moby: { archMap: unknown; syscalls: MobyRule[] }, caps: readonly string[] = RUNNER_CAPS): SeccompProfile {
  const deny = new Set<string>(EXPLICIT_DENY);
  const rules: SeccompRule[] = [];
  for (const r of moby.syscalls) {
    // Resolve capability conditions statically for exactly the runner's capabilities.
    if (!(r.includes?.caps ?? []).every((c) => caps.includes(c))) continue;
    if ((r.excludes?.caps ?? []).some((c) => caps.includes(c))) continue;
    if (r.action !== 'SCMP_ACT_ALLOW') continue;
    const names = r.names.filter((n) => !deny.has(n));
    if (names.length === 0) continue;
    const rule: SeccompRule = { names, action: 'SCMP_ACT_ALLOW' };
    if (r.args !== undefined) rule.args = r.args as SeccompRule['args'];
    const inc: NonNullable<SeccompRule['includes']> = {};
    if (r.includes?.arches !== undefined) inc.arches = r.includes.arches;
    if (r.includes?.minKernel !== undefined) inc.minKernel = r.includes.minKernel;
    if (Object.keys(inc).length > 0) rule.includes = inc;
    if (r.excludes?.arches !== undefined) rule.excludes = { arches: r.excludes.arches };
    rules.push(rule);
  }
  rules.push({ names: ['pivot_root'], action: 'SCMP_ACT_ALLOW', comment: 'runsc: sandbox root (E1)' });
  for (const [name, value] of Object.entries(PTRACE_REQUESTS)) {
    rules.push({ names: ['ptrace'], action: 'SCMP_ACT_ALLOW', args: [{ index: 0, value, valueTwo: 0, op: 'SCMP_CMP_EQ' }], comment: `systrap: ${name} only (E1)` });
  }
  rules.push({ names: [...deny].filter((n) => n !== 'ptrace').toSorted(), action: 'SCMP_ACT_ERRNO', errnoRet: 1, comment: 'spec 034 C1 explicit deny' });
  return { defaultAction: 'SCMP_ACT_ERRNO', defaultErrnoRet: 1, archMap: moby.archMap, syscalls: rules };
}

export const render = (profile: SeccompProfile) => `${JSON.stringify(profile, null, 2)}\n`;

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '../../..');
export const PROFILE_PATHS = [join(HERE, 'seccomp-plugin-runner.json'), join(ROOT, 'deploy/compose/seccomp/plugin-runner.json')];
/** Spec 039 T009: the personal host profile, same generator with the launcher's 6 capabilities. */
export const PERSONAL_PROFILE_PATH = join(ROOT, 'deploy/compose/seccomp/runtime-personal.json');

async function mobyProfile(): Promise<string> {
  const cache = join(ROOT, '.tmp/plugin-runner/moby-seccomp-default.json');
  let text = existsSync(cache) ? readFileSync(cache, 'utf8') : undefined;
  if (text === undefined) {
    const res = await fetch(MOBY_PROFILE.url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    text = await res.text();
  }
  const got = createHash('sha256').update(text).digest('hex');
  if (got !== MOBY_PROFILE.sha256) throw new Error(`moby profile SHA-256 mismatch: ${got}`);
  mkdirSync(dirname(cache), { recursive: true });
  writeFileSync(cache, text);
  return text;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const moby = JSON.parse(await mobyProfile()) as { archMap: unknown; syscalls: MobyRule[] };
  const out = render(generateProfile(moby));
  const personal = render(generateProfile(moby, LAUNCHER_CAPS));
  const targets: [string, string][] = [...PROFILE_PATHS.map((p): [string, string] => [p, out]), [PERSONAL_PROFILE_PATH, personal]];
  if (process.argv.includes('--check')) {
    const stale = targets.filter(([p, text]) => !existsSync(p) || readFileSync(p, 'utf8') !== text).map(([p]) => p);
    if (stale.length > 0) {
      console.error(`seccomp profile out of date: ${stale.join(', ')} (run node apps/plugin-runner/image/gen-seccomp.ts)`);
      process.exit(1);
    }
  } else {
    for (const [p, text] of targets) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text);
    }
  }
  const allowed = new Set(JSON.parse(out).syscalls.filter((r: SeccompRule) => r.action === 'SCMP_ACT_ALLOW').flatMap((r: SeccompRule) => r.names));
  console.log(JSON.stringify({ allowedNames: allowed.size }));
}
