import { KernelError, type InstanceComposition, type KernelProfile } from '@guling/kernel-port';
import type { DshDialect, PatchEntry } from './dialects/types.ts';

export interface PatchFile {
  name: string;
  /** JSON is valid YAML; DSH's loader reads it as a patch list. */
  content: string;
}

/**
 * Ordered patch files. Baseline (shared instances): provider → security; the security layer is always last because any
 * later layer could re-enable a row (ADR-0014). Personal compositions (ADR-0045): provider → personal, the personal layer
 * last — it is not a security boundary there (a bundle's own patch can re-enable rows; the sandbox and network boundary
 * are). Row contents come from the dialect. Agent-factory presets never produce a patch (spec 036 AC4, ADR-0041).
 */
export function compilePatches(dialect: DshDialect, profile: KernelProfile, composition?: InstanceComposition, options: { creatorSkillsDir?: string } = {}): PatchFile[] {
  const personal = composition !== undefined && composition.policy !== 'baseline';
  // Spec 043 AC3: the authoring layer (personal set + plugin manager + Creator skills) replaces the personal layer, last.
  const authoring = composition?.policy === 'authoring';
  if (authoring && dialect.authoring === undefined) throw new KernelError('invalid-profile', 'authoring composition unsupported');
  const layers: [string, PatchEntry[]][] = [
    ['provider', dialect.providerLayer(profile)],
    authoring
      ? ['authoring', dialect.authoring!.layer(profile, composition, options.creatorSkillsDir ?? dialect.authoring!.creatorSkillsDir)]
      : personal ? ['personal', dialect.personalLayer(profile, composition)] : ['security', dialect.securityLayer(profile)],
  ];
  return layers.map(([kind, entries], i) => ({ name: `patches/${String(i).padStart(2, '0')}-${kind}.json`, content: JSON.stringify(entries, null, 2) }));
}
