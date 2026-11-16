// Spec 038 T001 / E1: derive the plugin-runner seccomp profile from moby's default profile.
// Usage: node gen-seccomp.ts <moby-default.json> <out.json> <mode: log|errno> [extra-allow,comma,separated] [extra-deny,...]
//  - caps conditions are resolved statically for the runner's 6 capabilities;
//  - the spec 034 C1 explicit-deny list is removed from every allow rule;
//  - mode "log": defaultAction SCMP_ACT_LOG (denied-by-profile syscalls are allowed but logged) to discover what runsc needs;
//  - mode "errno": defaultAction SCMP_ACT_ERRNO(EPERM); deny-list syscalls also get an explicit ERRNO rule.
import { readFileSync, writeFileSync } from 'node:fs';

export const RUNNER_CAPS = ['CAP_SYS_ADMIN', 'CAP_SETUID', 'CAP_SETGID', 'CAP_SYS_CHROOT', 'CAP_SETPCAP', 'CAP_SETFCAP'];

// Spec 034 design 4.1 explicit deny list (ptrace and setns included: allowed only if E1 proves runsc needs them).
export const EXPLICIT_DENY = [
  'bpf', 'perf_event_open', 'keyctl', 'add_key', 'request_key', 'userfaultfd',
  'io_uring_setup', 'io_uring_enter', 'io_uring_register',
  'init_module', 'finit_module', 'delete_module', 'kexec_load', 'kexec_file_load',
  'open_by_handle_at', 'name_to_handle_at', 'process_vm_readv', 'process_vm_writev', 'pidfd_getfd',
  'fsopen', 'fsconfig', 'fsmount', 'move_mount', 'open_tree', 'mount_setattr', 'fspick',
  'reboot', 'swapon', 'swapoff', 'acct', 'quotactl', 'quotactl_fd', 'lookup_dcookie',
  'ptrace', 'kcmp', 'process_madvise',
];

interface Rule { names: string[]; action: string; args?: unknown[]; includes?: { caps?: string[]; arches?: string[]; minKernel?: string }; excludes?: { caps?: string[]; arches?: string[] }; errnoRet?: number; comment?: string }

const [src, out, mode, extraAllowArg = '', extraDenyArg = ''] = process.argv.slice(2);
if (!src || !out || (mode !== 'log' && mode !== 'errno')) throw new Error('usage: gen-seccomp.ts <src> <out> log|errno [extraAllow] [extraDeny]');
const extraAllow = extraAllowArg.split(',').filter(Boolean);
const deny = new Set([...EXPLICIT_DENY, ...extraDenyArg.split(',').filter(Boolean)]);
for (const n of extraAllow) deny.delete(n);

const moby = JSON.parse(readFileSync(src, 'utf8')) as { archMap: unknown; syscalls: Rule[] };
const rules: Rule[] = [];
for (const r of moby.syscalls) {
  const incCaps = r.includes?.caps ?? [];
  const excCaps = r.excludes?.caps ?? [];
  if (!incCaps.every((c) => RUNNER_CAPS.includes(c))) continue;
  if (excCaps.some((c) => RUNNER_CAPS.includes(c))) continue;
  if (r.action !== 'SCMP_ACT_ALLOW') continue; // only ERRNO rule left is clone3-without-SYS_ADMIN, excluded above
  const names = r.names.filter((n) => !deny.has(n) && !(n === 'ptrace' && process.env.PTRACE_REQS));
  if (!names.length) continue;
  const rule: Rule = { names, action: 'SCMP_ACT_ALLOW' };
  if (r.args) rule.args = r.args;
  const inc: Rule['includes'] = {};
  if (r.includes?.arches) inc.arches = r.includes.arches;
  if (r.includes?.minKernel) inc.minKernel = r.includes.minKernel;
  if (Object.keys(inc).length) rule.includes = inc;
  if (r.excludes?.arches) rule.excludes = { arches: r.excludes.arches };
  rules.push(rule);
}
// PTRACE_REQS (comma-separated request numbers): allow ptrace only for these requests (argument filter on arg 0).
const ptraceReqs = (process.env.PTRACE_REQS ?? '').split(',').filter(Boolean).map(Number);
const plain = extraAllow.filter((n) => !(n === 'ptrace' && ptraceReqs.length));
if (plain.length) rules.push({ names: plain, action: 'SCMP_ACT_ALLOW', comment: 'E1: required by runsc (found by iterating on EPERM in runsc debug logs)' });
if (extraAllow.includes('ptrace')) for (const req of ptraceReqs) rules.push({ names: ['ptrace'], action: 'SCMP_ACT_ALLOW', args: [{ index: 0, value: req, valueTwo: 0, op: 'SCMP_CMP_EQ' }], comment: 'E1: systrap ptrace request' });
if (mode === 'errno') rules.push({ names: [...deny].toSorted(), action: 'SCMP_ACT_ERRNO', errnoRet: 1, comment: 'spec 034 C1 explicit deny' });

const profile = { defaultAction: mode === 'log' ? 'SCMP_ACT_LOG' : 'SCMP_ACT_ERRNO', defaultErrnoRet: 1, archMap: moby.archMap, syscalls: rules };
writeFileSync(out, JSON.stringify(profile, null, 2) + '\n');
const allowed = new Set(rules.filter((r) => r.action === 'SCMP_ACT_ALLOW').flatMap((r) => r.names));
console.log(JSON.stringify({ out, mode, allowRules: rules.length, allowedNames: allowed.size, denied: deny.size, extraAllow }));
