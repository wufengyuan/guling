// Fixed runsc invocation (spec 038 design 3; same constraint set as spec 034 design 4.3, where the flag list is
// locked verbatim by a unit test). Never built from request data; never run through a shell.

export const RUNSC_PATH = '/usr/local/bin/runsc';
export const CHOOM_PATH = '/usr/bin/choom';
/** `oom_score_adj` given to runsc and inherited by its Sentry and gofer (design 3 "OCI 规格"). */
export const SANDBOX_OOM_SCORE_ADJ = 1000;

/** Global flags for every runsc subcommand, in this exact order (`--root` first). */
export function runscGlobalFlags(stateRoot: string): string[] {
  return [
    `--root=${stateRoot}`,
    '--platform=systrap',
    '--network=none',
    '--directfs=false',
    '--overlay2=none',
    '--host-uds=none',
    '--host-fifo=none',
    '--file-access=exclusive',
    '--net-raw=false',
    '--nvproxy=false',
    '--tpuproxy=false',
    '--debug=false',
    '--strace=false',
    '--systemd-cgroup=false',
    '--ignore-cgroups=false',
  ];
}

const CALL_ID = /^c[0-9a-f]{16}$/;

export function assertCallId(id: string): void {
  if (!CALL_ID.test(id)) throw new Error('invalid call id');
}

/**
 * `choom -n 1000 -- runsc … run --bundle=<dir> <id>`: choom raises its own oom_score_adj (unprivileged) and execs
 * runsc directly; if the write fails choom exits non-zero without running runsc (fail closed, review L7).
 */
export function runCommand(stateRoot: string, bundleDir: string, id: string, runsc = RUNSC_PATH, choom = CHOOM_PATH): { file: string; args: string[] } {
  assertCallId(id);
  return { file: choom, args: ['-n', String(SANDBOX_OOM_SCORE_ADJ), '--', runsc, ...runscGlobalFlags(stateRoot), 'run', `--bundle=${bundleDir}`, id] };
}

export function killArgs(stateRoot: string, id: string): string[] {
  assertCallId(id);
  return [...runscGlobalFlags(stateRoot), 'kill', id, 'KILL'];
}

export function deleteArgs(stateRoot: string, id: string): string[] {
  assertCallId(id);
  return [...runscGlobalFlags(stateRoot), 'delete', '--force', id];
}

export function listArgs(stateRoot: string): string[] {
  return [...runscGlobalFlags(stateRoot), 'list', '-quiet'];
}
