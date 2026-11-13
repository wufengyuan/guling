import type { KernelProfile } from '@guling/kernel-port';
import type { DshDialect, PatchEntry } from './dialects/types.ts';

export interface PatchFile {
  name: string;
  /** JSON is valid YAML; DSH's loader reads it as a patch list. */
  content: string;
}

/**
 * Ordered patch files: provider → presets (Agent factory, reserved) → security. The security layer is always
 * last because any later layer could re-enable a row (ADR-0014). Row contents come from the dialect.
 */
export function compilePatches(dialect: DshDialect, profile: KernelProfile, presetLayers: PatchEntry[][] = []): PatchFile[] {
  const layers = [dialect.providerLayer(profile), ...presetLayers, dialect.securityLayer(profile)];
  return layers.map((entries, i) => ({
    name: `patches/${String(i).padStart(2, '0')}-${i === 0 ? 'provider' : i === layers.length - 1 ? 'security' : 'preset'}.json`,
    content: JSON.stringify(entries, null, 2),
  }));
}
