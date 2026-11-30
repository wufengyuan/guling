import { z } from 'zod';

/** Identifies the kernel implementation an instance runs. Recorded per instance by the runtime pool. */
export const KernelDescriptor = z.object({
  kind: z.string().min(1), // 'dsh' | 'fake' | future kernels
  version: z.string().min(1),
  dialect: z.string().min(1),
});
export type KernelDescriptor = z.infer<typeof KernelDescriptor>;

/**
 * What a kernel can do. Business code branches on these, never on version numbers (ADR-0004).
 */
export const KernelCapabilities = z.object({
  /** Each session has its own absolute working directory. */
  perSessionWorkingDirectory: z.boolean(),
  /** How the per-session context token reaches the tool bus (ADR-0010). */
  contextPropagation: z.enum(['session-tool-headers', 'context-plugin']),
  /**
   * Sessions can switch model independently. Only executor sessions use it (root sessions never name a model): `false`
   * runs executors in the "全域内" degraded form on the executor pool instance's default model (ADR-0029, spec 024 AC1).
   */
  perSessionModel: z.boolean(),
  cancel: z.boolean(),
  /**
   * After an in-place restart that keeps the plan's `stateDirs`, `resumeSession` restores sessions (ADR-0017).
   * The platform only recovers in place when the plan also declares `stateDirs`; `resume` without them means
   * "resume within one process" and a crash takes the interrupt path.
   */
  resume: z.boolean(),
  /**
   * The kernel may send native permission requests. Shared instances always reject (ADR-0013); personal instances forward
   * them to the member when `permissionForwarding` is true (ADR-0045).
   */
  externalPermissionRequests: z.boolean(),
  /** Whether in-kernel subagents see session-mounted tools. Guling does not rely on them (ADR-0012). */
  subagentsInheritSessionTools: z.boolean(),
  /** Layered AGENTS.md instruction files are loaded from the working directory chain. */
  instructionFiles: z.boolean(),
  /** The driver implements `healthCheck()` (a cheap round trip that detects hung kernels). */
  healthCheck: z.boolean(),
  /**
   * Total bytes of the AGENTS.md chain the kernel reads (all levels, before its own labels). Absent = unknown: the
   * platform refuses sessions that need a server-rendered instruction file (spec 036 preset sessions).
   */
  instructionBudgetBytes: z.number().int().positive().optional(),
  /** The adapter provides the personal capability set (ADR-0045, spec 040 AC1). */
  personalComposition: z.boolean(),
  /** How plugins are installed into a profile: the kernel's documented CLI in a preparation sandbox, or not at all. */
  profilePreparation: z.enum(['dsh-plugin-cli', 'none']),
  /**
   * How a prepared profile can be mounted read-only outside the kernel's writable home (PX-E12): entry by entry, or not at
   * all. `none` keeps personal instances on the baseline composition (spec 040 AC1).
   */
  externalProfileDir: z.enum(['per-entry', 'none']),
  /** The driver can hand native permission requests to a platform handler (`KernelDriver.setPermissionHandler`). */
  permissionForwarding: z.boolean(),
  /**
   * Spec 043 AC3: the adapter provides the authoring composition (ADR-0045 "创作实例"): the personal set plus the kernel's
   * plugin manager (every request answered "reject" by the platform) and its plugin-development skills. True only together
   * with `personalComposition`, `permissionForwarding`, `profilePreparation !== 'none'` and `externalProfileDir !== 'none'`
   * (`authoringPrerequisitesMissing` returns the missing ones; the adapter refuses to construct otherwise); then
   * `permissionTools.parseInstallTarget` and `authoringEnv` exist.
   */
  authoringComposition: z.boolean(),
  /**
   * Spec 052: prompts may carry inline images (PNG / JPEG / WebP / GIF). Whether a running instance accepts them also
   * depends on its model (`KernelDriver.acceptsImages()`); absent = false.
   */
  promptImages: z.boolean().optional(),
  /**
   * Spec 051 revision 2026-11-29: a plugin's settings page can save in personal / authoring instances; the instance records
   * the saved settings for the platform and the composition takes them back (`InstanceComposition.pluginConfigs`). True only
   * together with `personalComposition` and `ProfilePreparation.pluginSettings`; absent = false.
   */
  pluginSettings: z.boolean().optional(),
});
export type KernelCapabilities = z.infer<typeof KernelCapabilities>;

/** The prerequisites of `authoringComposition` that are missing (empty when it may be true). */
export function authoringPrerequisitesMissing(caps: KernelCapabilities): string[] {
  const missing: string[] = [];
  if (!caps.personalComposition) missing.push('personalComposition');
  if (!caps.permissionForwarding) missing.push('permissionForwarding');
  if (caps.profilePreparation === 'none') missing.push('profilePreparation');
  if (caps.externalProfileDir === 'none') missing.push('externalProfileDir');
  return missing;
}

/** Minimum capabilities the platform requires to start (fail fast otherwise). */
export const REQUIRED_CAPABILITIES: Partial<KernelCapabilities> = {
  perSessionWorkingDirectory: true,
  cancel: true,
  instructionFiles: true,
};

export function missingCapabilities(caps: KernelCapabilities, required: Partial<KernelCapabilities> = REQUIRED_CAPABILITIES): string[] {
  return Object.entries(required)
    .filter(([key, value]) => caps[key as keyof KernelCapabilities] !== value)
    .map(([key]) => key);
}

/** How executor sessions get their model (spec 024 AC1); judged on capabilities only, never on a version number. */
export type ExecutorModelRouting = 'per-session' | 'shared' | 'none';

/** ADR-0012 / ADR-0029: executor sessions need cancel and per-session tool headers; per-session model decides the form. */
export function executorModelRouting(caps: KernelCapabilities): ExecutorModelRouting {
  if (!caps.cancel || caps.contextPropagation !== 'session-tool-headers') return 'none';
  return caps.perSessionModel ? 'per-session' : 'shared';
}
