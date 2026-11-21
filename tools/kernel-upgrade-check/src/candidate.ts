// Spec 047 (kernel review M2): the candidate directory of `pnpm kernel:check` is prepared from the candidate's own runtime
// directory when it has one — its pnpm-workspace.yaml and its committed pnpm-lock.yaml (installed with --frozen-lockfile),
// so the contract suite measures exactly the dependency tree the runtime image installs. Without a runtime directory, the
// production version's workspace file and a fresh resolution.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function prepareCandidateDir(root: string, workDir: string, version: string, production: string): { installArgs: string[]; lockfile: 'runtime' | 'resolved' } {
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, 'package.json'), JSON.stringify({ name: `kernel-check-${version}`, private: true, dependencies: { '@deepseek-ai/dsh': version } }, null, 2));
  const own = join(root, `runtime/dsh-${version}`);
  const workspace = existsSync(join(own, 'pnpm-workspace.yaml')) ? join(own, 'pnpm-workspace.yaml') : join(root, `runtime/dsh-${production}/pnpm-workspace.yaml`);
  writeFileSync(join(workDir, 'pnpm-workspace.yaml'), readFileSync(workspace, 'utf8'));
  if (existsSync(join(own, 'pnpm-lock.yaml'))) {
    copyFileSync(join(own, 'pnpm-lock.yaml'), join(workDir, 'pnpm-lock.yaml'));
    return { installArgs: ['install', '--frozen-lockfile'], lockfile: 'runtime' };
  }
  return { installArgs: ['install'], lockfile: 'resolved' };
}
