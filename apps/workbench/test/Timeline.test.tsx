import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/components/Conversation.tsx';
import type { SessionEvent } from '../src/events/types.ts';
import { session } from './helpers.tsx';

let seq = 0;
const ev = (e: Record<string, unknown>) => ({ seq: ++seq, at: `2026-11-13T00:00:0${seq % 10}Z`, ...e }) as SessionEvent;

describe('REQ-CH-001 AC6 执行时间线', () => {
  it('lists tool calls, permission rejections, agent questions; delivered results are labelled; hidden events on demand', async () => {
    seq = 0;
    const onSelectTool = vi.fn();
    render(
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
    render(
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
