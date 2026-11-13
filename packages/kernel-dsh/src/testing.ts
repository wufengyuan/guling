// Test/dev helpers: let other workspace packages (contract runs, e2e) use a locally installed DSH without
// referencing DSH themselves (kernel isolation, ADR-0002).
import { createRequire } from 'node:module';
import { DEFAULT_ALLOWED_ENV, type LaunchPolicy } from '@guling/runtime-launcher';
import { dialectFor } from './dialects/index.ts';

const require = createRequire(import.meta.url);

export { productionVersion } from './support-matrix.ts';

/** Path of the DSH bin installed as kernel-dsh's dev dependency (local development and tests only). */
export function localDshBin(): string {
  return require.resolve('@deepseek-ai/dsh/lib/bin.js');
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
