import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXPLICIT_DENY, PTRACE_REQUESTS, RUNNER_CAPS, type SeccompProfile } from '../image/gen-seccomp.ts';

const ROOT = join(import.meta.dirname, '../../..');
const PROFILE = join(ROOT, 'apps/plugin-runner/image/seccomp-plugin-runner.json');
const COMPOSE_COPY = join(ROOT, 'deploy/compose/seccomp/plugin-runner.json');

describe('plugin-runner seccomp profile (spec 038 design 3)', () => {
  it('NFR-SEC-001 seccomp 只按参数允许 7 种 ptrace 请求且不含显式拒绝项', () => {
    const text = readFileSync(PROFILE, 'utf8');
    expect(readFileSync(COMPOSE_COPY, 'utf8')).toBe(text);
    const profile = JSON.parse(text) as SeccompProfile;
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO');
    expect(RUNNER_CAPS).toEqual(['CAP_SYS_ADMIN', 'CAP_SETUID', 'CAP_SETGID', 'CAP_SYS_CHROOT']);
    const allow = profile.syscalls.filter((r) => r.action === 'SCMP_ACT_ALLOW');

    // ptrace: never unconditional; exactly the 7 requests, each as arg 0 SCMP_CMP_EQ.
    const ptrace = allow.filter((r) => r.names.includes('ptrace'));
    for (const r of ptrace) {
      expect(r.names).toEqual(['ptrace']);
      expect(r.args).toHaveLength(1);
      expect(r.args?.[0]).toMatchObject({ index: 0, op: 'SCMP_CMP_EQ' });
    }
    expect(ptrace.map((r) => r.args?.[0]?.value).toSorted((a, b) => (a ?? 0) - (b ?? 0))).toEqual([7, 16, 17, 0x4200, 0x4204, 0x4205, 0x420b]);
    expect(Object.keys(PTRACE_REQUESTS)).toHaveLength(7);

    // None of the spec 034 C1 explicit-deny syscalls in any allow rule (ptrace only as above).
    const allowedNames = new Set(allow.flatMap((r) => r.names));
    for (const name of EXPLICIT_DENY.filter((n) => n !== 'ptrace')) expect(allowedNames.has(name), name).toBe(false);
    for (const name of ['bpf', 'perf_event_open', 'keyctl', 'userfaultfd', 'io_uring_setup', 'init_module', 'kexec_load']) expect(allowedNames.has(name), name).toBe(false);
    // Capability conditions were resolved statically: no rule depends on caps any more.
    expect(text).not.toContain('"caps"');

    expect(allowedNames.has('pivot_root')).toBe(true);
    // Sanity: a usable profile (E1: 392 names).
    expect(allowedNames.size).toBeGreaterThan(300);
    expect(allowedNames.has('mount')).toBe(true);
  });
});
