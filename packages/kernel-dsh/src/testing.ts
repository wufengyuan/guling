// Test/dev helpers: let other workspace packages (contract runs, e2e) use a locally installed DSH without
// referencing DSH themselves (kernel isolation, ADR-0002).
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { DEFAULT_ALLOWED_ENV, type LaunchPolicy } from '@guling/runtime-launcher';
import { dialectFor } from './dialects/index.ts';

const require = createRequire(import.meta.url);

export { productionVersion } from './support-matrix.ts';

/** Path of the DSH bin installed as kernel-dsh's dev dependency (local development and tests only). */
export function localDshBin(): string {
  return require.resolve('@deepseek-ai/dsh/lib/bin.js');
}

/**
 * Spec 043: the Creator skill directory of a local DSH install (the plugin-development skills shipped in its agent-preset
 * package; the image copies the same directory to the dialect's `creatorSkillsDir`).
 */
export function localCreatorSkillsDir(binPath: string = localDshBin()): string {
  // Spec 047: a candidate bin given by its pnpm symlink path (KERNEL_CHECK_BIN) resolves its dependencies from the real path.
  const fromDsh = createRequire(realpathSync(binPath));
  return join(dirname(fromDsh.resolve('@deepseek-ai/dsh-agent-preset/package.json')), 'skills');
}

/** The runtime-host launch policy matching a DSH version's dialect, for a given bin path. */
export function launchPolicyFor(version: string, binPath: string, command = process.execPath): LaunchPolicy {
  const dialect = dialectFor(version);
  if (dialect === undefined) throw new Error(`no dialect for DSH ${version}`);
  return {
    allowedCommands: [command],
    allowedEntries: [binPath],
    allowedFlags: [...dialect.launch.flags],
    allowedEnv: [...DEFAULT_ALLOWED_ENV, ...Object.keys(dialect.launch.env)],
  };
}
