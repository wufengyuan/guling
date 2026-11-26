// Session event types (docs/04-api/asyncapi/session-events.yaml). Hand-written: event-types.test.ts keeps this
// list equal to the AsyncAPI document. EventSource only delivers types with a registered listener, so a new
// server event must be added to AsyncAPI first, then here.

export const EVENT_TYPES = [
  'session.started',
  'session.domain-only',
  'user.message',
  'message.delta',
  'thought.delta',
  'tool.call',
  'tool.update',
  'turn.end',
  'turn.failed',
  'usage',
  'permission.requested',
  'permission.decided',
  'instance.rebuilt',
  'plugin.revoked',
  'workspace.quarantined',
  'instance.preparing',
  'kernel.unknown',
  'pep.decision',
  'session.interrupted',
  'session.recovering',
  'session.recovered',
  'session.closed',
  'approval.requested',
  'approval.resolved',
  'break-glass.started',
  'break-glass.ended',
  'authoring.trial-requested',
  'authoring.draft-updated',
  'authoring.forked',
  'authoring.closed',
  'executor.started',
  'executor.step',
  'executor.ended',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];
export const TERMINAL_EVENTS: ReadonlySet<string> = new Set(['session.closed', 'session.interrupted']);

type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
export interface ToolSource {
  kind: 'builtin' | 'guling' | 'plugin' | 'workspace-skill' | 'personal-skill' | 'unknown';
  packageName?: string;
  title?: string;
  candidates?: { packageName: string; title?: string }[];
  /** Spec 044: the MCP server and the tool within it, computed by core with the adapter (never parsed here). */
  server?: string;
  tool?: string;
}
type ApprovalOutcome = 'answered' | 'approved' | 'rejected' | 'expired';

export interface Payloads {
  'session.started': { purpose?: string; kind?: 'standard' | 'authoring' };
  'session.domain-only': { domainOnly: boolean };
  'user.message': { text: string; origin?: 'approval' | 'executor'; executorId?: string; mode?: 'A' | 'B' | 'B2' | 'C'; images?: { id: string; mimeType: string; bytes: number; sha256: string }[] };
  'message.delta': { text: string };
  'thought.delta': { text: string };
  'tool.call': {
    toolCallId: string;
    title: string;
    toolName?: string;
    status: ToolStatus;
    input?: unknown;
    // Spec 042 AC8: display-only fields reported by (or inferred for) a personal instance.
    category?: 'skill' | 'subagent' | 'other';
    skillName?: string;
    locations?: string[];
    source?: ToolSource;
    reportedBy?: 'instance';
  };
  'tool.update': { toolCallId: string; status?: ToolStatus; output?: string };
  'turn.end': { stopReason: 'end_turn' | 'cancelled' | 'max_tokens' | 'refusal' | 'error' };
  'turn.failed': { message?: string };
  usage: { used?: number; size?: number };
  'permission.requested': { title?: string; decision?: 'rejected' | 'cancelled'; approvalId?: string; toolName?: string; summary?: string; reportedBy?: 'instance'; expiresAt?: string };
  'permission.decided': { approvalId?: string; result: 'allow-once' | 'reject'; by: string };
  'instance.rebuilt': { reason: string; quarantineDir?: string | null; message: string };
  'plugin.revoked': { entryTitle: string; versionLabel: string; sha256: string };
  'workspace.quarantined': { dir: string; moved: number; gitConfigs?: number; fallbackDirs?: number };
  'instance.preparing': { phase: string; step?: number; total?: number };
  'kernel.unknown': { kind?: string; raw?: unknown };
  'pep.decision': { tool: string; server?: string; decision: 'allow' | 'redact' | 'deny' | 'needs_approval'; reason: string; redacted?: number; approvalId?: string; breakGlass?: boolean; executorId?: string };
  'session.interrupted': { reason?: string };
  'session.recovering': { reason?: string };
  'session.recovered': { reason?: string };
  'session.closed': { reason?: string };
  'approval.requested': { approvalId: string; kind: 'question' | 'write' | 'kernel-permission'; title: string; question: string; options?: string[]; expiresAt: string };
  'approval.resolved': { approvalId: string; status: ApprovalOutcome; answer?: string; delivered: boolean };
  'break-glass.started': { breakGlassId: string; expiresAt: string };
  'break-glass.ended': { breakGlassId: string; reason: 'user' | 'expired' | 'session-closed' | 'disabled' | 'cap-lowered' };
  // Spec 043 AC6 / AC9 / AC12: authoring sessions.
  'authoring.trial-requested': { requestId: string; path: string; reportedBy: 'instance'; expiresAt: string };
  'authoring.draft-updated': { draftId: string; state: 'packing' | 'scanning' | 'ready' | 'rejected' | 'submitted' | 'discarded'; phase?: 'pack' | 'scan' | 'decide' | 'done'; purpose?: 'trial' | 'submit'; codes?: string[]; versionId?: string; path?: string; rootName?: string; auto?: boolean };
  // Spec 053: "修改此插件" — the installed plugin's files written into the authoring workspace.
  'authoring.forked': ForkInfo;
  // Spec 024: Guling executors (server-written; never the DSH in-process subagents reported by an instance).
  'executor.started': { executorId: string; number: number; model: string; ceiling: 'L1' | 'L2' | 'L3' };
  'executor.step': { executorId: string; kind?: 'tool' | 'permission' | 'unknown'; toolCallId?: string; tool?: string; status?: string; unknownKind?: string };
  'executor.ended': { executorId: string; number?: number; status: 'completed' | 'failed' | 'expired' | 'cancelled' | 'interrupted'; reason: string; l3Served?: boolean; mode?: 'A' | 'B' | 'B2' | 'C'; replaced?: number };
  'authoring.closed': { reason: 'member-removed' | 'tenant-offboarded' | 'local-tools-off' | 'retention-expired' | 'reset' | 'platform-review-consent-removed' | 'platform-role-removed' | 'review-item-invalid'; restarted?: boolean };
}

/** One event as received over SSE: `seq` is the SSE id; every payload carries `at`. */
export type SessionEvent = { [K in EventType]: { seq: number; type: K; at: string } & Payloads[K] }[EventType];

// Member-level to-do stream (spec 017 AC17, AsyncAPI channel `todoEvents`): a signal to refetch, nothing more.
export const TODO_EVENT_TYPES = ['todo.changed'] as const;
export const TODO_KINDS = ['space-grant', 'break-glass-review'] as const;
export type TodoKind = (typeof TODO_KINDS)[number];

/** Spec 053: the draft an authoring session was opened with ("修改此插件"). */
export interface ForkInfo {
  state: 'seeding' | 'ready' | 'failed';
  path: string;
  name: string;
  version: string;
  mode: 'new-version' | 'derived';
  basedOn: { source: 'tenant' | 'platform'; entryId: string; versionId: string; title: string; packageName: string; version: string };
  files?: number;
  skipped?: number;
  reason?: string;
}
