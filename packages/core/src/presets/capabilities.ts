// Spec 036 design 4.5: preset availability branches on KernelCapabilities only, never on a kernel version (NFR-UPG-001).
import type { KernelCapabilities } from '@guling/kernel-port';
import { DomainError } from '../errors.ts';

export type PresetUnavailableReason = 'route-unsupported' | 'instructions-unsupported';

/** Why a kernel cannot host a preset session (undefined = it can). */
export function presetUnavailableReason(caps: KernelCapabilities, defaultModel: string, routes: { orchestrator?: string }): PresetUnavailableReason | undefined {
  // Every preset session uses the server-rendered instruction file: the kernel must read the chain and declare its budget.
  if (!caps.instructionFiles || caps.instructionBudgetBytes === undefined) return 'instructions-unsupported';
  // perSessionModel is still a required capability (spec 024 AC1 plans to drop it): unreachable today, kept for then.
  if (routes.orchestrator !== undefined && routes.orchestrator !== defaultModel && !caps.perSessionModel) return 'route-unsupported';
  return undefined;
}

export function assertPresetSupported(caps: KernelCapabilities, defaultModel: string, routes: { orchestrator?: string }): void {
  const reason = presetUnavailableReason(caps, defaultModel, routes);
  if (reason === 'instructions-unsupported') throw new DomainError('conflict', '当前内核不支持 agent 说明，无法使用该 preset', { publicCode: 'preset-instructions-unsupported' });
  if (reason === 'route-unsupported') throw new DomainError('conflict', '当前内核不支持按会话选择模型，无法使用该 preset', { publicCode: 'preset-route-unsupported' });
}
