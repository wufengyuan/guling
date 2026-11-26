// Session events → turns (spec 006 design). Queue model: the server writes `user.message` when a message is
// queued, and runs queued messages one at a time, so output always belongs to the oldest unfinished turn.
import type { ForkInfo, SessionEvent, ToolSource } from '../events/types.ts';

export interface ToolCall {
  toolCallId: string;
  name: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  input: unknown;
  output: string | undefined;
  startedAt: string;
  updatedAt: string;
  /** The tool bus PEP's decision for this call (spec 010 AC8). */
  pep?: PepView;
  /** Spec 042 AC8: display-only fields of a personal instance's call (reported by the instance). */
  category?: 'skill' | 'subagent' | 'other';
  skillName?: string;
  locations?: string[];
  source?: ToolSource;
  reportedBy?: 'instance';
}

export interface PepView {
  decision: 'allow' | 'redact' | 'deny' | 'needs_approval';
  reason: string;
  redacted?: number;
  /** Spec 017 AC15: the data scope of this call was raised by break-glass. */
  breakGlass?: boolean;
}

/** Spec 017 AC15: break-glass start / end, shown in the record in event order. */
export interface Mark {
  seq: number;
  kind: 'break-glass.started' | 'break-glass.ended';
  text: string;
  at: string;
}

export interface TurnApproval {
  approvalId: string;
  question: string;
  status: 'pending' | 'answered' | 'approved' | 'rejected' | 'expired';
  answer?: string;
  delivered?: boolean;
}

export type Step =
  | { kind: 'tool'; toolCallId: string }
  /** Spec 042 AC11: a forwarded request carries its approval id (card in the conversation); others were refused. */
  | { kind: 'permission'; title: string; at: string; approvalId?: string; toolName?: string; summary?: string; reportedBy?: 'instance'; autoAllowed?: boolean }
  | { kind: 'approval'; approvalId: string }
  /** A decision whose tool call is not (yet) in the timeline. */
  | { kind: 'pep'; tool: string; server?: string; pep: PepView; at: string }
  /** Spec 043 AC6: a plugin-manager install of a workspace directory, offered as a non-blocking "试用" card. */
  | { kind: 'trial'; requestId: string; path: string; expiresAt: string; at: string }
  /** Spec 024 AC13 / AC24: a Guling executor card (built from server events only). */
  | { kind: 'executor'; executorId: string };

/** Spec 024 AC13: what the workbench shows of an executor — structure only (its content is never stored). */
export interface ExecutorView {
  executorId: string;
  number: number;
  model: string;
  ceiling: 'L1' | 'L2' | 'L3';
  status: 'running' | 'completed' | 'failed' | 'expired' | 'cancelled' | 'interrupted';
  steps: { toolCallId?: string; tool?: string; status?: string; kind: string; pep?: PepView }[];
  reason?: string;
  mode?: 'A' | 'B' | 'B2' | 'C';
  replaced?: number;
}

export interface Turn {
  seq: number;
  /** The message that opened the turn; `fromApproval` when it is a delivered to-do result. */
  prompt: string;
  /** Spec 052: images sent with the message (ids; bytes via `api.imageUrl`). */
  images?: { id: string; mimeType: string; bytes: number }[];
  fromApproval: boolean;
  /** Spec 024 AC13: the turn was opened by an executor's result ("执行者 #n 的结果"). */
  fromExecutor?: { executorId: string; number?: number; mode?: 'A' | 'B' | 'B2' | 'C' };
  /** Spec 024: executors started in this turn, by id. */
  executors: Map<string, ExecutorView>;
  at: string;
  reply: string;
  thought: string;
  tools: Map<string, ToolCall>;
  approvals: Map<string, TurnApproval>;
  steps: Step[];
  usage?: { used?: number; size?: number };
  done: boolean;
  stopReason?: string;
  failed?: string;
}

export interface Timeline {
  turns: Turn[];
  notices: { seq: number; type: string; text: string; at: string }[];
  hidden: { seq: number; type: string; at: string }[];
  /** Break-glass marks; rendered between turns by `seq`. */
  marks: Mark[];
  /** Break-glass state from the latest event: undefined = no event seen (use the session record). */
  breakGlass: { id: string; expiresAt: string } | null | undefined;
  ended: boolean;
  /** Spec 042 AC13: file paths reported by tool calls, most recent first (reported by the instance). */
  files: { path: string; toolCallId: string; at: string }[];
  /** Spec 042 AC11: approval outcomes seen in the stream (the in-conversation card's final state). */
  approvalOutcomes: Map<string, string>;
  /** Spec 043 AC9: the latest state per draft (the drafts panel refetches on change). */
  drafts: Map<string, { state: string; phase?: string; purpose?: string; codes?: string[]; versionId?: string; path?: string; rootName?: string; auto?: boolean; seq: number }>;
  /** Spec 053: the installed plugin this authoring session was opened with ("修改此插件"), latest state. */
  fork?: ForkInfo;
  /** Spec 049 AC6: the latest `authoring.closed` reason (the drafts panel explains a platform review item that left). */
  authoringClosed?: string;
}

const AUTHORING_CLOSED: Record<string, string> = {
  'member-removed': '你已离开本空间，创作会话已关闭，草稿已删除',
  'tenant-offboarded': '本单位已停用，创作会话已关闭',
  'local-tools-off': '本空间关闭了本地工具，创作实例已停止',
  'retention-expired': '创作实例数据已到保留期，已删除',
  reset: '创作实例已重置，本会话不能继续',
  // Spec 049 AC5
  'platform-review-consent-removed': '本单位已把你移出平台审核试用名单，创作实例已停止',
  'platform-role-removed': '你已不是平台管理员，创作实例已停止',
  // security review L1: a restart that failed (or did not happen) falls back to a stop — the event says which
  'review-item-invalid': '审核项已失效，创作实例已停止',
  'review-item-invalid-restarted': '审核项已失效，创作实例已重启',
};
const BREAK_GLASS_END: Record<string, string> = { user: '已手动结束', expired: '已到期', 'session-closed': '会话已关闭', disabled: '空间已关闭紧急访问', 'cap-lowered': '时长上限已调低' };

const newTurn = (seq: number, prompt: string, fromApproval: boolean, at: string): Turn => ({
  seq,
  prompt,
  fromApproval,
  at,
  reply: '',
  thought: '',
  tools: new Map(),
  approvals: new Map(),
  executors: new Map(),
  steps: [],
  done: false,
});

/** Spec 024 AC13: mode B results are wrapped in markers — shown without them. */
export const stripL3Markers = (text: string): string => text.replaceAll('⟦L3⟧', '').replaceAll('⟦/L3⟧', '');

/** Spec 044: with a source computed by core, match on its server and tool (a data mount decision names its server). */
const sourceMatches = (source: ToolSource | undefined, pep: { tool: string; server?: string }) => source?.server !== undefined && source.server === (pep.server ?? 'guling') && (source.tool === undefined || source.tool === pep.tool);
/**
 * Calls without a core-computed source (shared instances; events from before 9.6): the legacy rule — the kernel shows
 * `mcp__guling__<tool>`, the PEP names the bus tool `<tool>` — and never for a decision that names a data server.
 */
const legacyMatches = (kernelName: string, pep: { tool: string; server?: string }) => pep.server === undefined && (kernelName === pep.tool || kernelName.endsWith(`__${pep.tool}`));
const toolMatches = (call: { name: string; source?: ToolSource }, pep: { tool: string; server?: string }) => (call.source?.server !== undefined ? sourceMatches(call.source, pep) : legacyMatches(call.name, pep));

/** Pure: events must be ordered by seq (the stream guarantees it). */
export function reduceEvents(events: readonly SessionEvent[]): Timeline {
  const t: Timeline = { turns: [], notices: [], hidden: [], marks: [], breakGlass: undefined, ended: false, files: [], approvalOutcomes: new Map(), drafts: new Map() };
  const current = (): Turn | undefined => t.turns.find((x) => !x.done) ?? t.turns.at(-1);
  const byApproval = new Map<string, Turn>();
  const byExecutor = new Map<string, Turn>();
  const executorNumbers = new Map<string, number>();
  for (const e of events) {
    switch (e.type) {
      case 'session.started':
        t.hidden.push({ seq: e.seq, type: e.type, at: e.at });
        break;
      case 'user.message': {
        const turn = newTurn(e.seq, e.mode === 'B' ? stripL3Markers(e.text) : e.text, e.origin === 'approval', e.at);
        if (e.images !== undefined && e.images.length > 0) turn.images = e.images.map((i) => ({ id: i.id, mimeType: i.mimeType, bytes: i.bytes }));
        if (e.origin === 'executor' && e.executorId !== undefined) turn.fromExecutor = { executorId: e.executorId, ...(executorNumbers.has(e.executorId) ? { number: executorNumbers.get(e.executorId)! } : {}), ...(e.mode === undefined ? {} : { mode: e.mode }) };
        t.turns.push(turn);
        break;
      }
      // Spec 024 AC13 / AC24: executor cards, from server events only; their steps never enter the parent's tool list.
      case 'executor.started': {
        const turn = current();
        executorNumbers.set(e.executorId, e.number);
        if (turn === undefined) {
          t.hidden.push({ seq: e.seq, type: e.type, at: e.at });
          break;
        }
        turn.executors.set(e.executorId, { executorId: e.executorId, number: e.number, model: e.model, ceiling: e.ceiling, status: 'running', steps: [] });
        turn.steps.push({ kind: 'executor', executorId: e.executorId });
        byExecutor.set(e.executorId, turn);
        break;
      }
      case 'executor.step': {
        const x = byExecutor.get(e.executorId)?.executors.get(e.executorId);
        if (x === undefined) break;
        const existing = e.toolCallId === undefined ? undefined : x.steps.find((s) => s.toolCallId === e.toolCallId);
        if (existing !== undefined) existing.status = e.status ?? existing.status;
        else x.steps.push({ kind: e.kind ?? 'tool', ...(e.toolCallId === undefined ? {} : { toolCallId: e.toolCallId }), ...(e.tool === undefined ? {} : { tool: e.tool }), ...(e.status === undefined ? {} : { status: e.status }) });
        break;
      }
      case 'executor.ended': {
        const x = byExecutor.get(e.executorId)?.executors.get(e.executorId);
        if (x === undefined) break;
        Object.assign(x, { status: e.status, reason: e.reason, ...(e.mode === undefined ? {} : { mode: e.mode }), ...(e.replaced === undefined ? {} : { replaced: e.replaced }) });
        break;
      }
      case 'message.delta': {
        const turn = current();
        if (turn) turn.reply += e.text;
        break;
      }
      case 'thought.delta': {
        const turn = current();
        if (turn) turn.thought += e.text;
        break;
      }
      case 'tool.call': {
        const turn = current();
        if (turn === undefined) break;
        const existing = turn.tools.get(e.toolCallId);
        if (existing === undefined) turn.steps.push({ kind: 'tool', toolCallId: e.toolCallId });
        const name = e.toolName ?? e.title;
        // A decision that arrived before its tool call is attached now.
        const early = existing?.pep === undefined ? turn.steps.findIndex((s) => s.kind === 'pep' && toolMatches({ name, ...(e.source === undefined ? {} : { source: e.source }) }, { tool: s.tool, ...(s.server === undefined ? {} : { server: s.server }) })) : -1;
        const pep = existing?.pep ?? (early >= 0 ? (turn.steps[early] as { pep: PepView }).pep : undefined);
        if (early >= 0) turn.steps.splice(early, 1);
        turn.tools.set(e.toolCallId, {
          toolCallId: e.toolCallId, name, status: e.status, input: e.input, output: existing?.output, startedAt: existing?.startedAt ?? e.at, updatedAt: e.at, ...(pep ? { pep } : {}),
          ...(e.category !== undefined ? { category: e.category } : {}), ...(e.skillName !== undefined ? { skillName: e.skillName } : {}),
          ...(e.locations !== undefined ? { locations: e.locations.slice(0, 20) } : {}), ...(e.source !== undefined ? { source: e.source } : {}), ...(e.reportedBy !== undefined ? { reportedBy: e.reportedBy } : {}),
        });
        for (const path of e.locations ?? []) {
          t.files = [{ path, toolCallId: e.toolCallId, at: e.at }, ...t.files.filter((f) => f.path !== path)].slice(0, 200);
        }
        break;
      }
      case 'pep.decision': {
        // Spec 024 AC11: an executor's decision belongs to its card, never to the parent's tool calls.
        if (e.executorId !== undefined) {
          const x = byExecutor.get(e.executorId)?.executors.get(e.executorId);
          const target = x?.steps.toReversed().find((s) => s.pep === undefined && s.tool === e.tool);
          const pv: PepView = { decision: e.decision, reason: e.reason, ...(e.redacted !== undefined ? { redacted: e.redacted } : {}) };
          if (target !== undefined) target.pep = pv;
          else x?.steps.push({ kind: 'pep', tool: e.tool, pep: pv });
          break;
        }
        const turn = current();
        if (turn === undefined) break;
        const pep: PepView = { decision: e.decision, reason: e.reason, ...(e.redacted !== undefined ? { redacted: e.redacted } : {}), ...(e.breakGlass === true ? { breakGlass: true } : {}) };
        const target = [...turn.tools.values()].toReversed().find((tc) => tc.pep === undefined && toolMatches(tc, e));
        if (target !== undefined) target.pep = pep;
        else turn.steps.push({ kind: 'pep', tool: e.tool, ...(e.server === undefined ? {} : { server: e.server }), pep, at: e.at });
        break;
      }
      case 'tool.update': {
        const turn = t.turns.find((x) => x.tools.has(e.toolCallId)) ?? current();
        if (turn === undefined) break;
        const prev = turn.tools.get(e.toolCallId);
        if (prev === undefined) turn.steps.push({ kind: 'tool', toolCallId: e.toolCallId });
        turn.tools.set(e.toolCallId, {
          toolCallId: e.toolCallId,
          name: prev?.name ?? e.toolCallId,
          status: e.status ?? prev?.status ?? 'pending',
          input: prev?.input,
          // The dialect sends the complete output each time: replace, never append.
          output: e.output ?? prev?.output,
          startedAt: prev?.startedAt ?? e.at,
          updatedAt: e.at,
          ...(prev?.pep ? { pep: prev.pep } : {}),
          ...(prev?.category !== undefined ? { category: prev.category } : {}), ...(prev?.skillName !== undefined ? { skillName: prev.skillName } : {}),
          ...(prev?.locations !== undefined ? { locations: prev.locations } : {}), ...(prev?.source !== undefined ? { source: prev.source } : {}), ...(prev?.reportedBy !== undefined ? { reportedBy: prev.reportedBy } : {}),
        });
        break;
      }
      case 'usage': {
        const turn = current();
        if (turn) turn.usage = { ...(e.used !== undefined ? { used: e.used } : {}), ...(e.size !== undefined ? { size: e.size } : {}) };
        break;
      }
      case 'permission.requested': {
        const turn = current();
        // Spec 040 AC10: a forwarded request shows its tool and the instance-reported summary.
        if (turn)
          turn.steps.push({
            kind: 'permission', title: e.toolName !== undefined ? `${e.toolName}（由实例报告）：${e.summary ?? ''}` : (e.title ?? ''), at: e.at,
            ...(e.approvalId !== undefined ? { approvalId: e.approvalId } : {}), ...(e.toolName !== undefined ? { toolName: e.toolName } : {}), ...(e.summary !== undefined ? { summary: e.summary } : {}), ...(e.reportedBy !== undefined ? { reportedBy: e.reportedBy } : {}),
          });
        break;
      }
      case 'approval.requested': {
        const turn = current();
        if (turn === undefined) break;
        turn.approvals.set(e.approvalId, { approvalId: e.approvalId, question: e.question, status: 'pending' });
        turn.steps.push({ kind: 'approval', approvalId: e.approvalId });
        byApproval.set(e.approvalId, turn);
        break;
      }
      case 'approval.resolved': {
        t.approvalOutcomes.set(e.approvalId, e.status);
        const turn = byApproval.get(e.approvalId);
        const a = turn?.approvals.get(e.approvalId);
        if (a) Object.assign(a, { status: e.status, delivered: e.delivered, ...(e.answer !== undefined ? { answer: e.answer } : {}) });
        break;
      }
      case 'turn.end': {
        const turn = t.turns.find((x) => !x.done);
        if (turn) Object.assign(turn, { done: true, stopReason: e.stopReason });
        break;
      }
      case 'turn.failed': {
        const turn = t.turns.find((x) => !x.done);
        if (turn) Object.assign(turn, { done: true, failed: e.message ?? '本轮处理失败' });
        break;
      }
      // Spec 039 AC7: the personal instance only uses in-domain models.
      case 'session.domain-only':
        if (e.domainOnly) t.notices.push({ seq: e.seq, type: e.type, text: '本会话只使用域内模型（已安装的插件含可执行代码）', at: e.at });
        break;
      // Spec 009 AC7: an in-place instance restart is a notice, not an end — the input stays usable.
      case 'session.recovering':
      case 'session.recovered':
        t.notices.push({ seq: e.seq, type: e.type, text: e.reason ?? (e.type === 'session.recovering' ? '正在恢复会话' : '会话已恢复'), at: e.at });
        break;
      case 'session.interrupted':
      case 'session.closed':
        t.notices.push({ seq: e.seq, type: e.type, text: e.reason ?? (e.type === 'session.closed' ? '会话已关闭' : '会话已中断'), at: e.at });
        t.ended = true;
        for (const turn of t.turns) turn.done = true;
        break;
      // Spec 040: instance-level notices (rebuild and quarantine shown; decisions and preparation progress in the record only).
      case 'instance.rebuilt':
        t.notices.push({ seq: e.seq, type: e.type, text: `${e.message}${e.quarantineDir ? `（${e.quarantineDir}）` : ''}`, at: e.at });
        break;
      case 'plugin.revoked':
        t.notices.push({ seq: e.seq, type: e.type, text: `插件「${e.entryTitle}」${e.versionLabel} 已被安全撤回，个人实例将停止，本会话随后中断`, at: e.at });
        break;
      case 'permission.decided': {
        if (e.approvalId !== undefined) t.approvalOutcomes.set(e.approvalId, e.result);
        // A rule's automatic allow (authoring: read-only plugin-manager listing) marks the request it answered.
        else if (e.result === 'allow-once') {
          const step = current()?.steps.findLast((s) => s.kind === 'permission' && s.approvalId === undefined);
          if (step?.kind === 'permission') step.autoAllowed = true;
        }
        t.hidden.push({ seq: e.seq, type: e.type, at: e.at });
        break;
      }
      case 'workspace.quarantined':
      case 'instance.preparing':
        t.hidden.push({ seq: e.seq, type: e.type, at: e.at });
        break;
      case 'kernel.unknown':
        t.hidden.push({ seq: e.seq, type: e.kind ? `kernel.unknown（${e.kind}）` : 'kernel.unknown', at: e.at });
        break;
      // Spec 017 AC15: marks in the record; the latest one drives the banner.
      case 'break-glass.started':
        t.marks.push({ seq: e.seq, kind: e.type, text: '开始紧急访问', at: e.at });
        t.breakGlass = { id: e.breakGlassId, expiresAt: e.expiresAt };
        break;
      case 'break-glass.ended':
        t.marks.push({ seq: e.seq, kind: e.type, text: `结束紧急访问（${BREAK_GLASS_END[e.reason] ?? e.reason}）`, at: e.at });
        if (t.breakGlass?.id === e.breakGlassId || t.breakGlass === undefined) t.breakGlass = null;
        break;
      // Spec 043: the trial card sits in the turn that asked; draft progress feeds the drafts panel; closure is a notice.
      case 'authoring.trial-requested': {
        const turn = current();
        const step: Step = { kind: 'trial', requestId: e.requestId, path: e.path, expiresAt: e.expiresAt, at: e.at };
        if (turn === undefined) t.hidden.push({ seq: e.seq, type: e.type, at: e.at });
        else turn.steps.push(step);
        break;
      }
      case 'authoring.draft-updated':
        t.drafts.set(e.draftId, { state: e.state, ...(e.phase === undefined ? {} : { phase: e.phase }), ...(e.purpose === undefined ? {} : { purpose: e.purpose }), ...(e.codes === undefined ? {} : { codes: e.codes }), ...(e.versionId === undefined ? {} : { versionId: e.versionId }), ...(e.path === undefined ? {} : { path: e.path }), ...(e.rootName === undefined ? {} : { rootName: e.rootName }), ...(e.auto === undefined ? {} : { auto: e.auto }), seq: e.seq });
        t.hidden.push({ seq: e.seq, type: e.type, at: e.at });
        break;
      case 'authoring.forked': {
        const { seq: _s, at: _a, type: _t, ...info } = e;
        if (info.basedOn === undefined) break;
        t.fork = info;
        t.notices.push({ seq: e.seq, type: e.type, text: e.state === 'seeding' ? `正在把「${e.basedOn.title}」${e.basedOn.version} 的文件放进创作工作区…` : e.state === 'ready' ? `已基于「${e.basedOn.title}」${e.basedOn.version} 建立草稿 ${e.path}（${e.mode === 'derived' ? '提交后成为新条目「基于 ' + e.basedOn.title + ' 修改」' : '提交后作为原条目的新版本'}，版本 ${e.version}）` : `没能放入「${e.basedOn.title}」的文件：${e.reason ?? '请稍后重试'}`, at: e.at });
        break;
      }
      case 'authoring.closed':
        t.notices.push({ seq: e.seq, type: e.type, text: AUTHORING_CLOSED[e.reason === 'review-item-invalid' && e.restarted === true ? 'review-item-invalid-restarted' : e.reason] ?? '创作会话已关闭', at: e.at });
        t.authoringClosed = e.reason;
        break;
      default: {
        // Exhaustive: a type added to EVENT_TYPES without a case here fails the type check.
        const unhandled: never = e;
        void unhandled;
      }
    }
  }
  return t;
}
