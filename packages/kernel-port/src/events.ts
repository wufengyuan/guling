import { z } from 'zod';

const base = { sessionId: z.string() };
/** Skill names as listed and requested (spec 042): the only form a skill name crosses the kernel port in. */
export const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Spec 042 T013 (security review L2): the longest tool title / tool name an adapter reports (display only). */
export const TOOL_TITLE_MAX = 256;

/**
 * Guling's standard kernel events (REQ-SES-006). Kernel notifications the dialect cannot map become
 * `kernel.unknown` with the raw payload preserved — never dropped.
 */
export const HarnessEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message.delta'), ...base, text: z.string() }),
  z.object({ type: z.literal('thought.delta'), ...base, text: z.string() }),
  z.object({
    type: z.literal('tool.call'),
    ...base,
    toolCallId: z.string(),
    title: z.string().max(TOOL_TITLE_MAX),
    /** Kernel-facing tool name if known (as produced by KernelAdapter.mountedToolName). */
    toolName: z.string().max(TOOL_TITLE_MAX).optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'failed']),
    input: z.unknown().optional(),
    /** Spec 042: the dialect's display category (skill load, in-process subagent, anything else). Reported by the instance. */
    category: z.enum(['skill', 'subagent', 'other']).optional(),
    /** Spec 042: the skill a `skill` call loads (validated name). */
    skillName: z.string().regex(SKILL_NAME).optional(),
    /** Spec 042: file paths the call names (from its input; ACP reports none, T001 E1). */
    locations: z.array(z.string().max(512)).max(20).optional(),
  }),
  z.object({
    type: z.literal('tool.update'),
    ...base,
    toolCallId: z.string(),
    status: z.enum(['pending', 'in_progress', 'completed', 'failed']).optional(),
    output: z.string().optional(),
  }),
  z.object({ type: z.literal('turn.end'), ...base, stopReason: z.enum(['end_turn', 'cancelled', 'max_tokens', 'refusal', 'error']) }),
  z.object({ type: z.literal('usage'), ...base, used: z.number(), size: z.number() }),
  z.object({
    type: z.literal('permission.requested'),
    ...base,
    title: z.string().max(TOOL_TITLE_MAX),
    decision: z.enum(['rejected', 'cancelled', 'allowed']),
    /** Why the driver decided without (or against) the handler: uncorrelated, ambiguous, input-changed, no-allow-option, handler-error. */
    reason: z.string().optional(),
    toolCallId: z.string().optional(),
  }),
  z.object({ type: z.literal('instance.exited'), sessionId: z.literal('*'), code: z.number().nullable(), signal: z.string().nullable() }),
  z.object({ type: z.literal('kernel.unknown'), sessionId: z.string(), kind: z.string(), raw: z.unknown() }),
]);
export type HarnessEvent = z.infer<typeof HarnessEvent>;
export type HarnessEventType = HarnessEvent['type'];
