import type { KernelProfile } from '@guling/kernel-port';
import type { DshDialect, PatchEntry } from './dialects/types.ts';

export interface PatchFile {
  name: string;
  /** JSON is valid YAML; DSH's loader reads it as a patch list. */
  content: string;
}

/**
 * Ordered patch files: provider → security. The security layer is always last because any later layer could re-enable
 * a row (ADR-0014). Row contents come from the dialect. Agent-factory presets never produce a patch (spec 036 AC4,
 * ADR-0041): they are per-session (instruction file, tool narrowing, session model), so the launch plan depends on the
 * space profile only.
 */
export function compilePatches(dialect: DshDialect, profile: KernelProfile): PatchFile[] {
  const layers: [string, PatchEntry[]][] = [
    ['provider', dialect.providerLayer(profile)],
    ['security', dialect.securityLayer(profile)],
  ];
  return layers.map(([kind, entries], i) => ({ name: `patches/${String(i).padStart(2, '0')}-${kind}.json`, content: JSON.stringify(entries, null, 2) }));
}
