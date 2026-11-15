import { Think } from '@ant-design/x';
import { Tag } from 'antd';
import { useState } from 'react';
import { zh } from '../i18n/zh.ts';
import type { Mark, PepView, Timeline as TimelineModel, ToolCall, Turn } from '../timeline/model.ts';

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

export function TurnView(props: { turn: Turn; selectedTool: string | undefined; onSelectTool(toolCallId: string): void }) {
  const { turn } = props;
  // AC6: each turn's steps can be folded; open by default.
  const [open, setOpen] = useState(true);
  return (
    <div className={`gl-turn${turn.done ? '' : ' is-open'}`} data-testid="turn">
      <div className={`gl-prompt${turn.fromApproval ? ' from-approval' : ''}`}>
        {turn.fromApproval ? <Tag color="volcano">{zh.approvalResult}</Tag> : null}
        {turn.prompt}
      </div>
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
                  <Tag color={TOOL_COLOR[tool.status]}>{zh.tool[tool.status]}</Tag>
                  {tool.pep ? <PepTag pep={tool.pep} /> : null}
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
              return (
                <div key={`p-${step.at}`} className="gl-step">
                  <Tag color="error">{zh.permissionRejected}</Tag>
                  <span className="gl-meta">{step.title}</span>
                </div>
              );
            }
            const a = turn.approvals.get(step.approvalId)!;
            return (
              <div key={step.approvalId} className="gl-step">
                <Tag color="volcano">{zh.byAgent}</Tag>
                <span>{a.question}</span>
                <span className="gl-meta">{zh.approvalState[a.status]}</span>
              </div>
            );
          })}
          </div>
          ) : null}
        </div>
      ) : null}
      <div className="gl-reply" data-testid="reply">
        {turn.reply}
      </div>
      <div className="gl-meta">
        {!turn.done ? zh.replying : null}
        {turn.stopReason && turn.stopReason !== 'end_turn' ? <Tag>{zh.stopReason[turn.stopReason] ?? turn.stopReason}</Tag> : null}
        {turn.failed ? <Tag color="error">{turn.failed}</Tag> : null}
        {turn.usage?.used !== undefined && turn.usage.size ? <span>{` ${zh.usage} ${Math.round((turn.usage.used / turn.usage.size) * 100)}%`}</span> : null}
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
