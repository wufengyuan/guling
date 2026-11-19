import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/components/Conversation.tsx';
import type { SessionEvent } from '../src/events/types.ts';
import { renderWith, session } from './helpers.tsx';

let seq = 0;
const ev = (e: Record<string, unknown>) => ({ seq: ++seq, at: `2026-11-13T00:00:0${seq % 10}Z`, ...e }) as SessionEvent;

const personal = () => session({ instanceClass: 'personal' }) as never;

describe('REQ-CH-001 AC6 执行时间线', () => {
  it('lists tool calls, permission rejections, agent questions; delivered results are labelled; hidden events on demand', async () => {
    seq = 0;
    const onSelectTool = vi.fn();
    renderWith(
      <Conversation
        session={session() as never}
        selectedTool={undefined}
        onSelectTool={onSelectTool}
        events={[
          ev({ type: 'user.message', text: '帮我查' }),
          ev({ type: 'tool.call', toolCallId: 'c1', title: 'mcp__guling__ask_user', toolName: 'mcp__guling__ask_user', status: 'pending' }),
          ev({ type: 'tool.update', toolCallId: 'c1', status: 'completed', output: '问题已发送' }),
          ev({ type: 'permission.requested', title: 'write', decision: 'rejected' }),
          ev({ type: 'approval.requested', approvalId: 'a1', kind: 'question', title: 'q', question: '哪个科室？', expiresAt: 'x' }),
          ev({ type: 'kernel.unknown', kind: 'session/update:plan', raw: {} }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
          ev({ type: 'user.message', text: '[古灵待办 a1] 已回答：心内科', origin: 'approval' }),
        ]}
      />,
    );
    expect(screen.getByText('mcp__guling__ask_user')).toBeTruthy();
    expect(screen.getByText('完成')).toBeTruthy();
    expect(screen.getByText('内核权限请求已拒绝')).toBeTruthy();
    expect(screen.getByText('哪个科室？')).toBeTruthy();
    expect(screen.getByText('待办处理结果')).toBeTruthy();
    expect(screen.queryByTestId('hidden-events')).toBeNull();
    await userEvent.click(screen.getByRole('switch'));
    expect(screen.getByTestId('hidden-events').textContent).toContain('session/update:plan');
    expect(screen.getByTestId('hidden-events').textContent).not.toContain('session.started'); // none in this stream
    expect(screen.getByTestId('tool-times').textContent).toMatch(/\d{1,2}:\d{2}:\d{2}–\d{1,2}:\d{2}:\d{2}/);
    await userEvent.click(screen.getByText('mcp__guling__ask_user'));
    expect(onSelectTool).toHaveBeenCalledWith('c1');
    // Each turn's steps fold and unfold.
    const toggle = screen.getAllByRole('button', { name: /执行过程/ })[0]!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('内核权限请求已拒绝')).toBeNull();
    await userEvent.click(toggle);
    expect(screen.getByText('内核权限请求已拒绝')).toBeTruthy();
  });
});

describe('REQ-TEN-007 规格 017 AC15 时间线标签', () => {
  it('shows start / end marks between turns and a red "紧急访问" tag on raised decisions only', () => {
    seq = 0;
    renderWith(
      <Conversation
        session={session() as never}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        events={[
          ev({ type: 'user.message', text: '第一问' }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
          ev({ type: 'break-glass.started', breakGlassId: 'b1', expiresAt: '2026-11-13T00:30:00Z' }),
          ev({ type: 'user.message', text: '第二问' }),
          ev({ type: 'tool.call', toolCallId: 'c1', title: 'mcp__guling__patient_list', toolName: 'mcp__guling__patient_list', status: 'completed' }),
          ev({ type: 'pep.decision', tool: 'patient_list', decision: 'allow', reason: '允许', breakGlass: true }),
          ev({ type: 'tool.call', toolCallId: 'c2', title: 'mcp__guling__lab_results', toolName: 'mcp__guling__lab_results', status: 'completed' }),
          ev({ type: 'pep.decision', tool: 'lab_results', decision: 'allow', reason: '允许' }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
          ev({ type: 'break-glass.ended', breakGlassId: 'b1', reason: 'user' }),
        ]}
      />,
    );
    const marks = screen.getAllByTestId('break-glass-mark').map((m) => m.textContent);
    expect(marks).toEqual([expect.stringContaining('开始紧急访问'), expect.stringContaining('结束紧急访问（已手动结束）')]);
    // Order in the record: turn 1, start mark, turn 2, end mark.
    const record = screen.getByTestId('conversation');
    const order = [...record.querySelectorAll('[data-testid="turn"], [data-testid="break-glass-mark"]')].map((n) => (n.getAttribute('data-testid') === 'turn' ? 'turn' : 'mark'));
    expect(order).toEqual(['turn', 'mark', 'turn', 'mark']);
    expect(screen.getAllByTestId('pep-break-glass')).toHaveLength(1);
    expect(screen.getByTestId('pep-break-glass').closest('[role="button"]')!.textContent).toContain('patient_list');
  });
});

describe('规格 042 时间线卡片', () => {
  it('REQ-CH-008 个人实例会话的工具卡片显示来源与由实例报告', () => {
    seq = 0;
    renderWith(
      <Conversation
        session={personal()}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        titles={new Map([['@demo/wb', '示例插件']])}
        events={[
          ev({ type: 'user.message', text: '查' }),
          ev({ type: 'tool.call', toolCallId: 'c1', title: 'wb_echo', status: 'completed', category: 'other', source: { kind: 'plugin', packageName: '@demo/wb' }, reportedBy: 'instance' }),
          ev({ type: 'tool.call', toolCallId: 'c2', title: 'bash', status: 'completed', category: 'other', source: { kind: 'builtin' }, reportedBy: 'instance' }),
          ev({ type: 'tool.call', toolCallId: 'c3', title: 'x_tool', status: 'completed', category: 'other', source: { kind: 'plugin', candidates: [{ packageName: '@demo/a' }, { packageName: '@demo/b', title: 'B 插件' }] }, reportedBy: 'instance' }),
          ev({ type: 'tool.call', toolCallId: 'c4', title: 'mcp__guling__kb', toolName: 'mcp__guling__kb', status: 'completed', category: 'other', source: { kind: 'guling' }, reportedBy: 'instance' }),
          ev({ type: 'tool.call', toolCallId: 'c5', title: 'mcp__guling__lookup', toolName: 'mcp__guling__lookup', status: 'completed', category: 'other', source: { kind: 'guling' }, reportedBy: 'instance' }),
          ev({ type: 'pep.decision', tool: 'lookup', decision: 'allow', reason: '允许' }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
        ]}
      />,
    );
    expect(screen.getAllByTestId('tool-source').map((e) => e.textContent)).toEqual(['插件 示例插件', 'DSH 内置', '插件（@demo/a、B 插件 之一）', '来源未知', '古灵工具']);
    expect(screen.getAllByTestId('reported').length).toBeGreaterThanOrEqual(5);
  });

  it('REQ-CH-008 skill 调用显示为可展开的 Instructions 卡片并可在右侧打开 SKILL.md', async () => {
    seq = 0;
    const onOpenSkill = vi.fn();
    renderWith(
      <Conversation
        session={personal()}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        onOpenSkill={onOpenSkill}
        events={[
          ev({ type: 'user.message', text: '/wb-notes 请回答' }),
          ev({ type: 'tool.call', toolCallId: 's1', title: 'skill', status: 'completed', category: 'skill', skillName: 'wb-notes', reportedBy: 'instance' }),
          ev({ type: 'tool.update', toolCallId: 's1', status: 'completed', output: '<skill_content name="wb-notes"><b>说明</b></skill_content>' }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
        ]}
      />,
    );
    const card = screen.getByTestId('instructions-card');
    expect(card.textContent).toContain('Instructions');
    expect(screen.queryByTestId('instructions-body')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Instructions/ }));
    const body = screen.getByTestId('instructions-body');
    expect(body.textContent).toContain('<b>说明</b>');
    expect(body.querySelector('b')).toBeNull();
    await userEvent.click(screen.getByTestId('skill-link'));
    expect(onOpenSkill).toHaveBeenCalledWith('wb-notes');
    await userEvent.click(screen.getByTestId('prompt-skill'));
    expect(onOpenSkill).toHaveBeenCalledTimes(2);
  });

  it('REQ-PLG-001 子 agent 卡片说明不能使用数据工具', () => {
    seq = 0;
    renderWith(
      <Conversation
        session={personal()}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        events={[ev({ type: 'user.message', text: '委派' }), ev({ type: 'tool.call', toolCallId: 'a1', title: 'subagent', status: 'completed', category: 'subagent', reportedBy: 'instance' }), ev({ type: 'turn.end', stopReason: 'end_turn' })]}
      />,
    );
    expect(screen.getByTestId('subagent-note').textContent).toContain('不能使用古灵的数据工具');
  });

  it('REQ-CH-008 个人实例会话中内核事件标由实例报告，古灵事件不标', () => {
    seq = 0;
    renderWith(
      <Conversation
        session={personal()}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        events={[
          ev({ type: 'user.message', text: '查' }),
          ev({ type: 'pep.decision', tool: 'lookup', decision: 'deny', reason: '超出范围' }),
          ev({ type: 'approval.requested', approvalId: 'q1', kind: 'question', title: 'q', question: '哪个科室？', expiresAt: 'x' }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
        ]}
      />,
    );
    expect(screen.queryAllByTestId('reported')).toEqual([]);
    expect(screen.getByTestId('reply-notice')).toBeTruthy();
  });

  it('REQ-APR-005 内核权限请求以卡片出现在对话中并可允许一次或拒绝', () => {
    seq = 0;
    renderWith(
      <Conversation
        session={personal()}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        renderPermission={(step) => <div data-testid="inline-permission">{`${step.toolName}:${step.approvalId}`}</div>}
        events={[
          ev({ type: 'user.message', text: '写文件' }),
          ev({ type: 'permission.requested', title: 'bash', approvalId: 'k1', toolName: 'bash', summary: 'touch /tmp/x（合成）', reportedBy: 'instance', expiresAt: 'x' }),
          ev({ type: 'permission.requested', title: 'write', decision: 'rejected' }),
        ]}
      />,
    );
    expect(screen.getByTestId('inline-permission').textContent).toBe('bash:k1');
    expect(screen.getByText('内核权限请求已拒绝')).toBeTruthy();
  });
});
