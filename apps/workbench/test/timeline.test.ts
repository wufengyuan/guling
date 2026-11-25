import { describe, expect, it } from 'vitest';
import type { SessionEvent } from '../src/events/types.ts';
import { reduceEvents } from '../src/timeline/model.ts';

let seq = 0;
const ev = (e: Record<string, unknown>): SessionEvent => ({ seq: ++seq, at: `2026-11-13T00:00:${String(seq).padStart(2, '0')}Z`, ...e }) as SessionEvent;

describe('REQ-CH-001 AC6 时间线归并（队列模型）', () => {
  it('assigns output to the oldest unfinished turn when messages were queued back to back', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'session.started', purpose: 'clinical' }),
      ev({ type: 'user.message', text: 'A' }),
      ev({ type: 'user.message', text: 'B' }),
      ev({ type: 'message.delta', text: '回复' }),
      ev({ type: 'message.delta', text: 'A' }),
      ev({ type: 'turn.end', stopReason: 'end_turn' }),
      ev({ type: 'message.delta', text: '回复B' }),
    ]);
    expect(t.turns.map((x) => [x.prompt, x.reply, x.done])).toEqual([
      ['A', '回复A', true],
      ['B', '回复B', false],
    ]);
  });

  it('a delivered to-do result queues behind the running turn and is marked as such', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'user.message', text: '查一下' }),
      ev({ type: 'approval.requested', approvalId: 'a1', kind: 'question', title: '科室', question: '科室？', expiresAt: 'x' }),
      ev({ type: 'user.message', text: '[古灵待办 a1] 已回答：心内科', origin: 'approval' }),
      ev({ type: 'approval.resolved', approvalId: 'a1', status: 'answered', answer: '心内科', delivered: true }),
      ev({ type: 'message.delta', text: '第一轮的回复' }),
      ev({ type: 'turn.end', stopReason: 'end_turn' }),
      ev({ type: 'message.delta', text: '收到' }),
    ]);
    expect(t.turns[0]!.reply).toBe('第一轮的回复');
    expect(t.turns[0]!.approvals.get('a1')).toMatchObject({ status: 'answered', answer: '心内科', delivered: true });
    expect(t.turns[1]).toMatchObject({ fromApproval: true, reply: '收到' });
  });

  it('merges tool calls by id, replaces output, prefers toolName, records stop reasons and failures', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'user.message', text: 'x' }),
      ev({ type: 'thought.delta', text: '想' }),
      ev({ type: 'tool.call', toolCallId: 'c1', title: 'mcp__guling__ask_user', toolName: 'mcp__guling__ask_user', status: 'pending', input: { q: 1 } }),
      ev({ type: 'tool.update', toolCallId: 'c1', status: 'in_progress', output: '部分' }),
      ev({ type: 'tool.update', toolCallId: 'c1', status: 'completed', output: '完整输出' }),
      ev({ type: 'permission.requested', title: 'write', decision: 'rejected' }),
      ev({ type: 'usage', used: 10, size: 100 }),
      ev({ type: 'turn.end', stopReason: 'cancelled' }),
      ev({ type: 'user.message', text: 'y' }),
      ev({ type: 'turn.failed', message: '本轮处理失败' }),
    ]);
    const [a, b] = t.turns;
    expect(a!.thought).toBe('想');
    expect(a!.tools.get('c1')).toMatchObject({ name: 'mcp__guling__ask_user', status: 'completed', output: '完整输出', input: { q: 1 } });
    expect(a!.steps.map((s) => s.kind)).toEqual(['tool', 'permission']);
    expect(a!.usage).toEqual({ used: 10, size: 100 });
    expect(a!.stopReason).toBe('cancelled');
    expect(b).toMatchObject({ done: true, failed: '本轮处理失败' });
    expect(t.ended).toBe(false);
  });

  it('hides kernel.unknown and ends every open turn on a terminal event', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'user.message', text: 'a' }),
      ev({ type: 'user.message', text: 'b' }),
      ev({ type: 'kernel.unknown', kind: 'session/update:plan', raw: {} }),
      ev({ type: 'session.interrupted', reason: '内核实例异常' }),
    ]);
    expect(t.hidden).toHaveLength(1);
    expect(reduceEvents([ev({ type: 'session.started', purpose: 'clinical' })]).hidden.map((h) => h.type)).toEqual(['session.started']);
    expect(t.turns.every((x) => x.done)).toBe(true);
    expect(t.ended).toBe(true);
    expect(t.notices[0]).toMatchObject({ type: 'session.interrupted', text: '内核实例异常' });
  });
});

describe('REQ-SES-002 实例原地恢复的提示（规格 009 AC7）', () => {
  it('recovery events are notices: the session does not end, the failed turn is closed by turn.failed, later turns work', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'user.message', text: '第一条' }),
      ev({ type: 'turn.failed', message: '本轮处理失败' }),
      ev({ type: 'session.recovering', reason: '内核实例异常，正在恢复会话' }),
      ev({ type: 'session.recovered', reason: '会话已恢复；中断时进行中的一轮未完成，如需请重新发送' }),
      ev({ type: 'user.message', text: '第二条' }),
    ]);
    expect(t.ended).toBe(false);
    expect(t.notices.map((n) => n.type)).toEqual(['session.recovering', 'session.recovered']);
    expect(t.notices[1]!.text).toContain('会话已恢复');
    expect(t.turns.map((x) => x.done)).toEqual([true, false]);
  });
});

describe('REQ-DP-002 PEP 判定挂到工具调用（规格 010 AC8）', () => {
  it('attaches a decision to the matching tool call, before or after the call event; unmatched decisions become steps', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'user.message', text: 'q' }),
      ev({ type: 'pep.decision', tool: 'his_lab_query', decision: 'redact', reason: '超出可见级别的字段已裁剪', redacted: 2 }),
      ev({ type: 'tool.call', toolCallId: 'c1', title: 'mcp__guling__his_lab_query', status: 'in_progress' }),
      ev({ type: 'tool.call', toolCallId: 'c2', title: 'mcp__guling__his_secret', status: 'in_progress' }),
      ev({ type: 'pep.decision', tool: 'his_secret', decision: 'deny', reason: '空间未对你的角色开放此工具' }),
      ev({ type: 'pep.decision', tool: 'ghost_tool', decision: 'deny', reason: '工具不存在或暂不可用' }),
      ev({ type: 'tool.update', toolCallId: 'c2', status: 'failed', output: '空间未对你的角色开放此工具' }),
    ]);
    const turn = t.turns[0]!;
    expect(turn.tools.get('c1')!.pep).toEqual({ decision: 'redact', reason: '超出可见级别的字段已裁剪', redacted: 2 });
    expect(turn.tools.get('c2')!.pep).toMatchObject({ decision: 'deny' }); // kept through the update
    expect(turn.steps.map((s) => s.kind)).toEqual(['tool', 'tool', 'pep']);
  });
});


describe('REQ-TEN-007 规格 017 AC15 紧急访问在时间线中', () => {
  it('records start and end as marks in event order and tracks the current break-glass', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'user.message', text: '查本空间患者' }),
      ev({ type: 'break-glass.started', breakGlassId: 'b1', expiresAt: '2026-11-13T00:30:00Z' }),
    ]);
    expect(t.marks.map((m) => [m.kind, m.text])).toEqual([['break-glass.started', '开始紧急访问']]);
    expect(t.breakGlass).toEqual({ id: 'b1', expiresAt: '2026-11-13T00:30:00Z' });
    expect(t.hidden).toEqual([]); // no longer a hidden placeholder

    const ended = reduceEvents([
      ev({ type: 'break-glass.started', breakGlassId: 'b2', expiresAt: 'x' }),
      ev({ type: 'break-glass.ended', breakGlassId: 'b2', reason: 'expired' }),
    ]);
    expect(ended.marks.map((m) => m.text)).toEqual(['开始紧急访问', '结束紧急访问（已到期）']);
    expect(ended.breakGlass).toBeNull();
  });

  it('without break-glass events the state is unknown (the session record decides); a stale end does not end a newer one', () => {
    seq = 0;
    expect(reduceEvents([ev({ type: 'user.message', text: 'x' })]).breakGlass).toBeUndefined();
    const t = reduceEvents([
      ev({ type: 'break-glass.started', breakGlassId: 'new', expiresAt: 'y' }),
      ev({ type: 'break-glass.ended', breakGlassId: 'old', reason: 'session-closed' }),
    ]);
    expect(t.breakGlass).toEqual({ id: 'new', expiresAt: 'y' });
  });

  it('a decision whose scope was raised carries breakGlass; others do not', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'user.message', text: 'x' }),
      ev({ type: 'tool.call', toolCallId: 'c1', title: 'mcp__guling__patient_list', toolName: 'mcp__guling__patient_list', status: 'pending' }),
      ev({ type: 'pep.decision', tool: 'patient_list', decision: 'allow', reason: '允许', breakGlass: true }),
      ev({ type: 'tool.call', toolCallId: 'c2', title: 'mcp__guling__order_draft', toolName: 'mcp__guling__order_draft', status: 'pending' }),
      ev({ type: 'pep.decision', tool: 'order_draft', decision: 'needs_approval', reason: '写操作需要用户确认' }),
    ]);
    const tools = t.turns[0]!.tools;
    expect(tools.get('c1')!.pep).toEqual({ decision: 'allow', reason: '允许', breakGlass: true });
    expect(tools.get('c2')!.pep).toEqual({ decision: 'needs_approval', reason: '写操作需要用户确认' });
  });
});

describe('规格 049 安全审查 L1 审核项失效的通知', () => {
  it('REQ-CH-008 审核项失效时按事件区分已重启与已停止（重启失败即停止）', () => {
    seq = 0;
    const restarted = reduceEvents([ev({ type: 'authoring.closed', reason: 'review-item-invalid', restarted: true })]);
    expect(restarted.notices.map((n) => n.text)).toEqual(['审核项已失效，创作实例已重启']);
    expect(restarted.authoringClosed).toBe('review-item-invalid');
    const stopped = reduceEvents([ev({ type: 'authoring.closed', reason: 'review-item-invalid', restarted: true }), ev({ type: 'authoring.closed', reason: 'review-item-invalid' })]);
    expect(stopped.notices.map((n) => n.text).at(-1)).toBe('审核项已失效，创作实例已停止');
  });
});

describe('原型期：规则自动允许的只读请求', () => {
  it('marks the instance-reported request a rule allowed (no approval card)', () => {
    seq = 0;
    const t = reduceEvents([
      ev({ type: 'session.started', purpose: 'clinical' }),
      ev({ type: 'user.message', text: 'x' }),
      ev({ type: 'permission.requested', toolName: 'plugin_manager', summary: 'action: list_plugins', reportedBy: 'instance' }),
      ev({ type: 'permission.decided', result: 'allow-once', by: 'rule:plugin-manager-list' }),
      ev({ type: 'permission.requested', toolName: 'plugin_manager', summary: 'action: set_plugin', reportedBy: 'instance' }),
      ev({ type: 'permission.decided', result: 'reject', by: 'rule:plugin-manager-not-local-dir' }),
    ]);
    const steps = t.turns[0]!.steps.filter((s) => s.kind === 'permission');
    expect(steps.map((s) => (s.kind === 'permission' ? s.autoAllowed === true : null))).toEqual([true, false]);
  });
});
