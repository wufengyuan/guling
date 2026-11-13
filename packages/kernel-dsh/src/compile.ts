import type { KernelProfile } from '@guling/kernel-port';
import type { DshDialect } from './dialects/types.ts';

export interface PatchFile {
  name: string;
  /** JSON is valid YAML; DSH's loader reads it as a patch list. */
  content: string;
}

type PatchEntry = { id: string; disabled?: boolean; config?: Record<string, unknown> };

/** Provider layer: every model goes through the Guling gateway (kernel-surface #3, #4). */
export function providerLayer(dialect: DshDialect, profile: KernelProfile): PatchEntry[] {
  const { providerRoute, displayName, api } = dialect.modelBinding;
  const gw = profile.modelGateway;
  return [
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          [providerRoute]: {
            displayName,
            apiKeyEnv: gw.apiKeyEnv,
            api,
            baseURL: gw.baseUrl,
            models: gw.models.map((m) => ({ id: m.id, ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}) })),
          },
        },
      },
    },
    { id: 'acp', config: { provider: providerRoute, model: gw.defaultModel } },
  ];
}

/**
 * Security layer (ADR-0014). Must be the LAST patch: later layers could re-enable rows. Row configs are
 * merged from dialect defaults because a patch replaces the whole config of a row.
 */
export function securityLayer(dialect: DshDialect, profile: KernelProfile): PatchEntry[] {
  return [
    ...dialect.disabledRows.map((id) => ({ id, disabled: true })),
    {
      id: dialect.instructions.row,
      config: {
        ...dialect.rowDefaults[dialect.instructions.row],
        projectRootMarkers: [profile.instructionRootMarker],
        instructionFileCandidates: [...dialect.instructions.candidates],
        localInstructionFileCandidates: [],
      },
    },
  ];
}

/** Ordered patch files: provider → (preset, reserved for the Agent factory) → security. */
export function compilePatches(dialect: DshDialect, profile: KernelProfile, presetLayers: PatchEntry[][] = []): PatchFile[] {
  const layers = [providerLayer(dialect, profile), ...presetLayers, securityLayer(dialect, profile)];
  return layers.map((entries, i) => ({
    name: `patches/${String(i).padStart(2, '0')}-${i === 0 ? 'provider' : i === layers.length - 1 ? 'security' : 'preset'}.json`,
    content: JSON.stringify(entries, null, 2),
  }));
}
