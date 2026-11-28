import { Think } from '@ant-design/x';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Checkbox, Input, Modal, Radio, Tag, Tooltip, message } from 'antd';
import { useState, type ReactNode } from 'react';
import { artifactsApi, type ArtifactScope } from '../api/artifacts.ts';
import { ApiError } from '../api/client.ts';
import { evaluationApi, feedbackKey, type Rating } from '../api/evaluation.ts';
import { zh } from '../i18n/zh.ts';
import { cleanReply, parseSkillLoad } from '../text/skillContent.ts';
import { IconCopy, IconFile, IconShare, IconThumbDown, IconThumbUp } from './icons.tsx';
import { SafeMarkdown } from './SafeMarkdown.tsx';
import type { ExecutorView, Mark, PepView, Step, Timeline as TimelineModel, ToolCall, Turn } from '../timeline/model.ts';
import { HandleText } from './HandleText.tsx';
import { PromptImages } from './ComposerImages.tsx';

/** Spec 042 AC12: the mark on content reported by a personal instance (plugin code can forge or hide it). */
export function ReportedTag() {
  return (
    <Tooltip title={zh.wb.reportedHint}>
      <Tag data-testid="reported">{zh.kernelPermission.reported}</Tag>
    </Tooltip>
  );
}

const normal = (x: string) => x.toLowerCase().replace(/^@[^/]+\//, '').replace(/[^a-z0-9]/g, '');
const tokens = (x: string) => x.toLowerCase().replace(/^@[^/]+\//, '').split(/[^a-z0-9]+/).filter((t) => t.length >= 2);

/**
 * Spec 042 2026-11-23 (product audit P1-1): among several candidate plugins, the one whose package name matches the tool
 * name (whole name first, then the leading word) when exactly one does. Display only — like the candidates themselves it
 * is an inference shown under "由实例报告", never a decision.
 */
export function narrowCandidates<T extends { packageName: string }>(toolName: string, candidates: readonly T[]): T[] {
  const t = normal(toolName);
  if (t === '' || candidates.length < 2) return [...candidates];
  const whole = candidates.filter((c) => {
    const n = normal(c.packageName);
    return n.length >= 3 && (t === n || t.includes(n) || n.includes(t));
  });
  if (whole.length === 1) return whole;
  const lead = tokens(toolName)[0];
  const byLead = lead === undefined ? [] : candidates.filter((c) => tokens(c.packageName)[0] === lead);
  return byLead.length === 1 ? byLead : [...candidates];
}

/** Spec 042 AC8: the display label of a tool's inferred source ("古灵工具" only with the tool bus's own PEP record). */
export function sourceLabel(tool: ToolCall, titles: ReadonlyMap<string, string> = new Map()): string | undefined {
  const s = tool.source;
  if (s === undefined) return undefined;
  const name = (p: { packageName: string; title?: string }) => p.title ?? titles.get(p.packageName) ?? p.packageName;
  switch (s.kind) {
    case 'builtin':
      return zh.wb.source.builtin;
    case 'guling':
      return tool.pep !== undefined ? zh.wb.source.guling : zh.wb.source.unknown;
    case 'workspace-skill':
      return zh.wb.source.workspaceSkill;
    case 'personal-skill':
      return zh.wb.source.personalSkill;
    case 'plugin':
      if (s.packageName !== undefined) return zh.wb.source.plugin(name({ packageName: s.packageName, ...(s.title === undefined ? {} : { title: s.title }) }));
      if (s.candidates === undefined || s.candidates.length === 0) return zh.wb.source.unknown;
      {
        const narrowed = narrowCandidates(tool.name, s.candidates);
        return narrowed.length === 1 ? zh.wb.source.plugin(name(narrowed[0]!)) : zh.wb.source.candidates(narrowed.map(name));
      }
    default:
      return zh.wb.source.unknown;
  }
}

/**
 * Spec 042 AC9: a model's skill load as an expandable card ("Instructions" in DSH). Spec 042 2026-11-23 (P0-4): the card
 * shows "已加载 skill /name" with the skill's title and first paragraph; the `<skill_content>` wrapper, DSH's resources
 * block and instance-internal paths are never shown. `/name` opens the reviewed SKILL.md in the right panel.
 */
function InstructionsCard({ tool, onOpenSkill }: { tool: ToolCall; onOpenSkill?: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const load = parseSkillLoad(tool.output, tool.skillName ?? '');
  const name = tool.skillName ?? load?.name ?? '';
  const body = load?.instructions ?? cleanReply(tool.output ?? '');
  return (
    <div className="gl-step is-skill" data-testid="instructions-card">
      <button type="button" className="gl-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? '▾' : '▸'} 已加载 skill
      </button>
      {name !== '' ? (
        <button type="button" className="gl-link-button gl-mono" data-testid="skill-link" title="在右侧查看 SKILL.md" onClick={() => onOpenSkill?.(name)}>
          /{name}
        </button>
      ) : null}
      {load?.title !== undefined ? <span data-testid="skill-title">{load.title}</span> : null}
      {tool.reportedBy === 'instance' ? <ReportedTag /> : null}
      {load?.summary !== undefined ? (
        <span className="gl-skill-summary" data-testid="skill-summary">
          {load.summary}
        </span>
      ) : null}
      {open ? (
        <pre className="gl-pre" style={{ flexBasis: '100%' }} data-testid="instructions-body">
          {body}
        </pre>
      ) : null}
    </div>
  );
}

const TOOL_COLOR: Record<string, string> = { pending: 'default', in_progress: 'processing', completed: 'success', failed: 'error' };
const clock = (iso: string) => (Number.isFinite(Date.parse(iso)) ? new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }) : '');
const duration = (t: ToolCall) => {
  const ms = Date.parse(t.updatedAt) - Date.parse(t.startedAt);
  return Number.isFinite(ms) && ms > 0 ? `${(ms / 1000).toFixed(1)} 秒` : '';
};

/** One turn: prompt, reply, thought and the execution steps (AC5, AC6). */
const PEP_COLOR: Record<string, string> = { allow: 'green', redact: 'gold', deny: 'red', needs_approval: 'orange' };

/** Spec 010 AC8: the PEP decision for a tool call, with its reason. */
function PepTag({ pep }: { pep: PepView }) {
  const label = pep.decision === 'redact' && pep.redacted ? `${zh.pep.redact} ${pep.redacted} 项` : zh.pep[pep.decision];
  return (
    <span data-testid="pep">
      <Tag color={PEP_COLOR[pep.decision]}>{label}</Tag>
      {pep.breakGlass ? (
        <Tag color="red" data-testid="pep-break-glass">
          {zh.breakGlass.tag}
        </Tag>
      ) : null}
      {pep.decision === 'allow' ? null : <span className="gl-meta">{pep.reason}</span>}
    </span>
  );
}

export interface TurnExtras {
  /** Spec 042: plugin titles by root package (from `me/plugins`). */
  titles?: ReadonlyMap<string, string>;
  onOpenSkill?: (name: string) => void;
  /** Spec 042 AC11: the in-conversation card of a forwarded kernel permission request. */
  renderPermission?: (step: Extract<Step, { kind: 'permission' }>) => ReactNode;
  /** Spec 042 2026-11-23 / spec 056: the session (feedback is stored on the server per session and turn; "分享" copies its link). */
  sessionId?: string;
  /** Spec 043 AC6: the "试用" card of a plugin-manager install request in an authoring session. */
  renderTrial?: (step: Extract<Step, { kind: 'trial' }>) => ReactNode;
}

/** Spec 024 AC13 / AC24: a Guling executor card — model, level label, status, steps (structure only), end reason. */
export function ExecutorCard({ x }: { x: ExecutorView }) {
  return (
    <div className="gl-step is-executor" data-testid="executor-card">
      <Tag color="geekblue">{zh.executor.title(x.number)}</Tag>
      <span className="gl-mono">{x.model}</span>
      <Tag color={x.ceiling === 'L3' ? 'purple' : 'default'} data-testid="executor-ceiling">{zh.executor.ceiling(x.ceiling)}</Tag>
      <Tag color={x.status === 'running' ? 'processing' : x.status === 'completed' ? 'success' : 'default'}>{zh.executor.status[x.status] ?? x.status}</Tag>
      {x.replaced !== undefined && x.replaced > 0 ? <span className="gl-meta">{zh.executor.replaced(x.replaced)}</span> : null}
      <div className="gl-meta">{zh.executor.note}</div>
      <div data-testid="executor-steps">
        {x.steps.map((s, i) => (
          <div key={`${s.toolCallId ?? s.kind}-${i}`} className="gl-step">
            <span className="gl-mono">{s.tool ?? s.kind}</span>
            {s.status !== undefined ? <Tag color={TOOL_COLOR[s.status]}>{zh.tool[s.status as keyof typeof zh.tool] ?? s.status}</Tag> : null}
            {s.pep !== undefined ? <PepTag pep={s.pep} /> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Spec 024 AC13: mode C results (the data plane's `{"rows":[…]}`) as a table; anything else as plain text. */
export function ExecutorResult({ text }: { text: string }) {
  const body = text.replace(/^\[古灵执行者 #\d+\] 结果：/, '');
  let rows: Record<string, unknown>[] | undefined;
  try {
    const parsed = JSON.parse(body) as { rows?: unknown };
    if (Array.isArray(parsed.rows) && parsed.rows.every((r) => r !== null && typeof r === 'object' && !Array.isArray(r))) rows = parsed.rows as Record<string, unknown>[];
  } catch {
    rows = undefined;
  }
  if (rows === undefined) return <HandleText text={text} />;
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return (
    <table className="gl-table" data-testid="executor-rows">
      <thead>
        <tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>{cols.map((c) => <td key={c}><HandleText text={r[c] === undefined ? '' : String(r[c])} /></td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

/** The link of a session ("分享"): it opens only for its own member (sessions are private; others get 404). */
export const sessionLink = (sessionId: string) => `${location.origin}${location.pathname}#/s/${sessionId}`;

const copy = (text: string, done: string) => void navigator.clipboard?.writeText(text).then(() => void message.success(done), () => undefined);
const errorText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

/**
 * Spec 056 package D: like / dislike and an optional comment are stored on the server per (session, turn) — only the
 * session's owner can write or read them; the console's "点评" list shows them to the space owner and the tenant admin.
 */
function FeedbackButtons({ sessionId, seq }: { sessionId: string; seq: number }) {
  const qc = useQueryClient();
  const mine = useQuery({ queryKey: feedbackKey(sessionId), queryFn: () => evaluationApi.sessionFeedback(sessionId), retry: false, staleTime: 60_000 });
  const saved = mine.data?.find((f) => f.seq === seq);
  const [local, setLocal] = useState<{ rating: Rating | undefined } | undefined>(undefined);
  const rating = local === undefined ? saved?.rating : local.rating;
  const [commentOpen, setCommentOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: feedbackKey(sessionId) });
  const vote = async (v: Rating) => {
    const next = rating === v ? undefined : v;
    setLocal({ rating: next });
    try {
      if (next === undefined) await evaluationApi.deleteFeedback(sessionId, seq);
      else await evaluationApi.putFeedback(sessionId, seq, next, saved?.comment ?? null);
      if (next === 'down' && !saved?.comment) {
        setComment('');
        setCommentOpen(true);
      }
    } catch (e) {
      setLocal(undefined);
      void message.error(errorText(e));
    } finally {
      refresh();
    }
  };
  const sendComment = async () => {
    setBusy(true);
    try {
      await evaluationApi.putFeedback(sessionId, seq, rating ?? 'down', comment.trim() === '' ? null : comment.trim());
      setLocal({ rating: rating ?? 'down' });
      setCommentOpen(false);
      void message.success('已提交意见');
    } catch (e) {
      void message.error(errorText(e));
    } finally {
      setBusy(false);
      refresh();
    }
  };
  return (
    <>
      <button type="button" className={`gl-icon-btn${rating === 'up' ? ' is-on' : ''}`} aria-label="有帮助" title="有帮助" aria-pressed={rating === 'up'} onClick={() => void vote('up')} data-testid="feedback-up">
        <IconThumbUp size={14} />
      </button>
      <button type="button" className={`gl-icon-btn${rating === 'down' ? ' is-on' : ''}`} aria-label="没帮助" title="没帮助" aria-pressed={rating === 'down'} onClick={() => void vote('down')} data-testid="feedback-down">
        <IconThumbDown size={14} />
      </button>
      {rating !== undefined ? (
        <button
          type="button"
          className="gl-link-button"
          title={saved?.comment ?? '写意见'}
          onClick={() => {
            setComment(saved?.comment ?? '');
            setCommentOpen(true);
          }}
          data-testid="feedback-comment"
        >
          {saved?.comment ? '已写意见' : '写意见'}
        </button>
      ) : null}
      <Modal open={commentOpen} title="对这条回复的意见" okText="提交" cancelText="不写了" confirmLoading={busy} onOk={() => void sendComment()} onCancel={() => setCommentOpen(false)} destroyOnHidden>
        <Input.TextArea aria-label="意见" value={comment} maxLength={500} showCount rows={4} placeholder="哪里不对、应该怎样回答（只写合成示例，不写真实患者信息）" onChange={(e) => setComment(e.target.value)} data-testid="feedback-comment-input" />
      </Modal>
    </>
  );
}

/** Spec 056 package D: "沉淀为产物" — the server takes the reply text from the session's events (never from here). */
function DepositButton({ sessionId, seq, reply }: { sessionId: string; seq: number; reply: string }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [scope, setScope] = useState<ArtifactScope>('space');
  const [submit, setSubmit] = useState(true);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const created = await artifactsApi.create({ sessionId, seq, title: title.trim(), scope });
      if (scope !== 'private' && submit) await artifactsApi.submit(created.id);
      setOpen(false);
      void message.success(scope === 'private' ? '已沉淀为产物（仅本人可见）' : submit ? '已沉淀为产物并提交审核' : '已沉淀为产物（草稿）');
    } catch (e) {
      void message.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button
        type="button"
        className="gl-icon-btn"
        aria-label="沉淀为产物"
        title="沉淀为产物"
        onClick={() => {
          setTitle(reply.replace(/\s+/g, ' ').trim().slice(0, 30));
          setOpen(true);
        }}
        data-testid="deposit-artifact"
      >
        <IconFile size={14} />
      </button>
      <Modal open={open} title="沉淀为产物" okText="沉淀" cancelText="取消" okButtonProps={{ disabled: title.trim() === '', ...({ 'data-testid': 'deposit-ok' } as object) }} confirmLoading={busy} onOk={() => void save()} onCancel={() => setOpen(false)} destroyOnHidden>
        <div style={{ display: 'grid', gap: 12 }} data-testid="deposit-dialog">
          <div className="gl-meta">内容为这条回复的全文（由服务端从会话记录中取出）。含真实身份证号、手机号或病历号的内容会被拒绝。</div>
          <Input aria-label="产物标题" value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} placeholder="标题" />
          <Radio.Group value={scope} onChange={(e) => setScope(e.target.value as ArtifactScope)} aria-label="发布范围">
            <Radio value="private">仅本人</Radio>
            <Radio value="space">本空间（负责人审核）</Radio>
            <Radio value="tenant">全院（租户管理员审核）</Radio>
          </Radio.Group>
          {scope !== 'private' ? (
            <Checkbox checked={submit} onChange={(e) => setSubmit(e.target.checked)}>
              立即提交审核
            </Checkbox>
          ) : null}
        </div>
      </Modal>
    </>
  );
}

function ReplyActions({ sessionId, seq, reply }: { sessionId: string | undefined; seq: number; reply: string }) {
  return (
    <>
      <button type="button" className="gl-icon-btn" aria-label={zh.shell.copy} title={zh.shell.copy} onClick={() => copy(reply, zh.shell.copied)}>
        <IconCopy size={14} />
      </button>
      {sessionId !== undefined ? (
        <>
          <FeedbackButtons sessionId={sessionId} seq={seq} />
          <DepositButton sessionId={sessionId} seq={seq} reply={reply} />
          <button type="button" className="gl-icon-btn" aria-label="分享" title="复制会话链接（只有你本人能打开）" onClick={() => copy(sessionLink(sessionId), '已复制会话链接')} data-testid="share">
            <IconShare size={14} />
          </button>
        </>
      ) : null}
    </>
  );
}

/** Spec 042 AC10: a prompt that starts with `/name` shows the skill name as a link to its SKILL.md. */
function Prompt({ text, onOpenSkill }: { text: string; onOpenSkill?: (name: string) => void }) {
  const m = /^\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})(\s|$)/.exec(text);
  if (m === null || onOpenSkill === undefined) return <HandleText text={text} />;
  return (
    <>
      <button type="button" className="gl-link-button gl-mono" data-testid="prompt-skill" onClick={() => onOpenSkill(m[1]!)}>
        /{m[1]}
      </button>
      <HandleText text={text.slice(m[0].length - m[2]!.length)} />
    </>
  );
}

export function TurnView(props: { turn: Turn; selectedTool: string | undefined; onSelectTool(toolCallId: string): void } & TurnExtras) {
  const { turn } = props;
  // AC6: each turn's steps can be folded; open by default.
  const [open, setOpen] = useState(true);
  const reply = cleanReply(turn.reply);
  return (
    <div className={`gl-turn${turn.done ? '' : ' is-open'}`} data-testid="turn">
      <div className={`gl-prompt${turn.fromApproval ? ' from-approval' : ''}${turn.fromExecutor ? ' from-executor' : ''}`}>
        {turn.fromApproval ? <Tag color="volcano">{zh.approvalResult}</Tag> : null}
        {turn.fromExecutor ? <Tag color="geekblue" data-testid="executor-result-tag">{zh.executor.result(turn.fromExecutor.number)}</Tag> : null}
        {turn.images !== undefined && props.sessionId !== undefined ? <PromptImages sessionId={props.sessionId} images={turn.images} /> : null}
        {turn.fromExecutor?.mode === 'C' ? <ExecutorResult text={turn.prompt} /> : turn.prompt === '' && turn.images !== undefined ? null : <Prompt text={turn.prompt} {...(props.onOpenSkill === undefined ? {} : { onOpenSkill: props.onOpenSkill })} />}
      </div>
      <div className="gl-turn-body">
      {turn.thought ? (
        <Think title={zh.thinking} defaultExpanded={false}>
          <div className="gl-reply gl-meta">{turn.thought}</div>
        </Think>
      ) : null}
      {turn.steps.length > 0 ? (
        <div style={{ margin: '6px 0' }}>
          <button type="button" className="gl-toggle gl-meta" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? '▾' : '▸'} {zh.steps}（{turn.steps.length}）
          </button>
          {open ? (
          <div data-testid="steps">
          {turn.steps.map((step) => {
            if (step.kind === 'tool') {
              const tool = turn.tools.get(step.toolCallId)!;
              if (tool.category === 'skill') return <InstructionsCard key={step.toolCallId} tool={tool} {...(props.onOpenSkill === undefined ? {} : { onOpenSkill: props.onOpenSkill })} />;
              const label = sourceLabel(tool, props.titles);
              // Spec 042 2026-11-23 (P1-4): in an authoring session the kernel's own install is refused and becomes Guling's
              // trial request (the very next step) — not a contradictory "失败". Matched by position, never by tool name
              // (kernel tool names live only in the dialects).
              const next = turn.steps[turn.steps.indexOf(step) + 1];
              const converted = tool.status === 'failed' && next?.kind === 'trial';
              return (
                <div
                  key={step.toolCallId}
                  role="button"
                  tabIndex={0}
                  className={`gl-step is-tool${props.selectedTool === step.toolCallId ? ' is-selected' : ''}`}
                  onClick={() => props.onSelectTool(step.toolCallId)}
                  onKeyDown={(e) => e.key === 'Enter' && props.onSelectTool(step.toolCallId)}
                >
                  <span className="gl-mono">{tool.name}</span>
                  <Tag color={converted ? 'processing' : TOOL_COLOR[tool.status]} data-testid="tool-status">{converted ? '已转为试用请求' : zh.tool[tool.status]}</Tag>
                  {tool.pep ? <PepTag pep={tool.pep} /> : null}
                  {label !== undefined ? (
                    <span className="gl-meta" data-testid="tool-source">
                      {label}
                    </span>
                  ) : null}
                  {tool.reportedBy === 'instance' ? <ReportedTag /> : null}
                  {tool.category === 'subagent' ? (
                    <div className="gl-meta" data-testid="subagent-note">
                      {zh.wb.subagentNote}
                    </div>
                  ) : null}
                  <span className="gl-meta" data-testid="tool-times">
                    {clock(tool.startedAt)}–{clock(tool.updatedAt)} {duration(tool)}
                  </span>
                </div>
              );
            }
            if (step.kind === 'pep') {
              return (
                <div key={`pep-${step.at}-${step.tool}`} className="gl-step">
                  <span className="gl-mono">{step.tool}</span>
                  <PepTag pep={step.pep} />
                </div>
              );
            }
            if (step.kind === 'permission') {
              if (step.approvalId !== undefined && props.renderPermission !== undefined) return <div key={`p-${step.at}`}>{props.renderPermission(step)}</div>;
              return (
                <div key={`p-${step.at}`} className="gl-step">
                  {step.autoAllowed === true ? <Tag color="success">{zh.permissionAutoAllowed}</Tag> : <Tag color="error">{zh.permissionRejected}</Tag>}
                  <span className="gl-meta">{step.title}</span>
                </div>
              );
            }
            if (step.kind === 'executor') {
              const x = turn.executors.get(step.executorId);
              return x === undefined ? null : <ExecutorCard key={`x-${step.executorId}`} x={x} />;
            }
            if (step.kind === 'trial') {
              if (props.renderTrial !== undefined) return <div key={`t-${step.requestId}`}>{props.renderTrial(step)}</div>;
              return (
                <div key={`t-${step.requestId}`} className="gl-step" data-testid="trial-step">
                  <Tag color="processing">{zh.authoring.trialRequested}</Tag>
                  <span className="gl-mono">{step.path}</span>
                  <ReportedTag />
                </div>
              );
            }
            const a = turn.approvals.get(step.approvalId)!;
            return (
              <div key={step.approvalId} className="gl-step">
                <Tag color="volcano">{zh.byAgent}</Tag>
                <span>
                  <HandleText text={a.question} />
                </span>
                <span className="gl-meta">{zh.approvalState[a.status]}</span>
              </div>
            );
          })}
          </div>
          ) : null}
        </div>
      ) : null}
      <div className="gl-reply" data-testid="reply">
        {/* Spec 042 2026-11-23: a finished reply is Markdown (restricted renderer, handles kept); streaming stays plain. */}
        {turn.done ? <SafeMarkdown text={reply} breaks testId="reply-md" renderText={(t, k) => <HandleText key={k} text={t} />} /> : <HandleText text={reply} />}
      </div>
      <div className="gl-reply-foot">
        {turn.done && reply !== '' ? <ReplyActions sessionId={props.sessionId} seq={turn.seq} reply={reply} /> : null}
        {!turn.done ? <span>{zh.replying}</span> : null}
        {turn.stopReason && turn.stopReason !== 'end_turn' ? <Tag>{zh.stopReason[turn.stopReason] ?? turn.stopReason}</Tag> : null}
        {turn.failed ? <Tag color="error">{turn.failed}</Tag> : null}
        {turn.usage?.used !== undefined && turn.usage.size ? <span>{`${zh.usage} ${Math.round((turn.usage.used / turn.usage.size) * 100)}%`}</span> : null}
        {turn.done ? <span>{clock(turn.at)}</span> : null}
      </div>
      </div>
    </div>
  );
}

/** Hidden events (kernel.unknown) behind "显示全部事件" (AC6). */
export function HiddenEvents({ timeline, show }: { timeline: TimelineModel; show: boolean }) {
  if (!show || timeline.hidden.length === 0) return null;
  return (
    <div data-testid="hidden-events">
      {timeline.hidden.map((h) => (
        <div key={h.seq} className="gl-step gl-meta">
          <span className="gl-mono">#{h.seq}</span> {h.type} <span>{h.at}</span>
        </div>
      ))}
    </div>
  );
}

/** Spec 017 AC15: "开始 / 结束紧急访问" in the record. */
export function MarkView({ mark }: { mark: Mark }) {
  return (
    <div className={`gl-mark${mark.kind === 'break-glass.started' ? ' is-start' : ''}`} data-testid="break-glass-mark">
      <Tag color="red">{zh.breakGlass.tag}</Tag>
      <span>{mark.text}</span>
      <span className="gl-meta">{clock(mark.at)}</span>
    </div>
  );
}
