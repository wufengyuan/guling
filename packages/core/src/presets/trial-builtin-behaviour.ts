// Spec 036 AC6 (design section 5): how a draft-preset trial session treats each call after the PDP. Writes follow
// ADR-0043 (not executed, no approval); built-in tools are registered one by one and anything unregistered is refused.
// Only built-ins that exist today are registered; held steps register theirs when they resume (kb_search 5.2,
// memory_lookup 5.3, delegate_executor 4.10, code_run / file_* 5.5: run normally; artifact_submit 5.4: refuse).
import type { DecisionKind, ToolDescriptor } from '../tool-policy.ts';

export type TrialBuiltinBehaviour = 'normal' | 'refuse';

export const TRIAL_BUILTIN_BEHAVIOUR: Readonly<Record<string, TrialBuiltinBehaviour>> = Object.freeze({
  /** Answered by the author themself. */
  ask_user: 'normal',
  /** Spec 056 P1: a read of the space's own knowledge base (as planned for 5.2). */
  kb_search: 'normal',
});

export const TRIAL_WRITE_SKIPPED_TEXT = '试跑会话不执行写操作，未创建待办';
export const TRIAL_BUILTIN_REFUSED_TEXT = '试跑会话中不可用';

export type TrialAction = 'execute' | 'skip-write' | 'refuse-builtin';

/**
 * After a non-deny decision in a trial session: a connector write — declared `write`, OR decided `needs_approval` — is
 * skipped (either condition suffices, so a write later allowed by policy still never runs); unregistered built-ins are refused.
 */
export function trialActionOf(tool: Pick<ToolDescriptor, 'name' | 'connector' | 'kind'>, decision: DecisionKind): TrialAction {
  if (tool.connector === null) return Object.hasOwn(TRIAL_BUILTIN_BEHAVIOUR, tool.name) && TRIAL_BUILTIN_BEHAVIOUR[tool.name] === 'normal' ? 'execute' : 'refuse-builtin';
  if (tool.kind === 'write' || decision === 'needs_approval') return 'skip-write';
  return 'execute';
}
