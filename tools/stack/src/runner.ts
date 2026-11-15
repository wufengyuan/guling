// The docker / compose runner used by the OpenBao bootstrap and the secrets commands (spec 019). Captured output stays in
// memory; nothing here prints it.
import { spawnSync } from 'node:child_process';
import type { Runner } from './openbao.ts';

export function composeRunner(cwd: string, composeArgs: (args: string[]) => string[]): Runner {
  let project: string | undefined;
  return {
    exec(service, args, opts = {}) {
      const r = spawnSync('docker', composeArgs(['exec', '-T', ...(opts.user ? ['-u', opts.user] : []), service, ...args]), { cwd, input: opts.input ?? '', encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
      return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    compose(args) {
      return spawnSync('docker', composeArgs(args), { cwd, stdio: ['ignore', 'inherit', 'inherit'] }).status ?? 1;
    },
    docker(args) {
      const r = spawnSync('docker', args, { cwd, encoding: 'utf8' });
      return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
    running(service) {
      return (spawnSync('docker', composeArgs(['ps', '--status', 'running', '-q', service]), { cwd, encoding: 'utf8' }).stdout ?? '').trim() !== '';
    },
    project() {
      project ??= (JSON.parse(spawnSync('docker', composeArgs(['config', '--format', 'json']), { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout) as { name: string }).name;
      return project;
    },
  };
}
