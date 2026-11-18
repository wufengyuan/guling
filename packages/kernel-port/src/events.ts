import { z } from 'zod';

const base = { sessionId: z.string() };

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
    title: z.string(),
    /** Kernel-facing tool name if known (as produced by KernelAdapter.mountedToolName). */
    toolName: z.string().optional(),
    status: z.enum(['pending', 'in_progress', 'completed', 'failed']),
    input: z.unknown().optional(),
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
    title: z.string(),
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
