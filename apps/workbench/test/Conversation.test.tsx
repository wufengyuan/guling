import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/components/Conversation.tsx';
import type { SessionEvent } from '../src/events/types.ts';
import { renderWith, mockApi, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
let seq = 0;
const ev = (e: Record<string, unknown>) => ({ seq: ++seq, at: '2026-11-13T00:00:00Z', ...e }) as SessionEvent;
const S = '55555555-5555-4555-8555-555555555555';
const view = (events: SessionEvent[], over = {}) => renderWith(<Conversation session={session(over) as never} events={events} selectedTool={undefined} onSelectTool={() => undefined} />);

describe('REQ-CH-001 AC5 流式对话', () => {
  it('sends a message; 429 shows the queue-full hint', async () => {
    const calls = mockApi({ [`POST /api/sessions/${S}/messages`]: { status: 429, body: { code: 'rate-limited', message: '消息排队已满，请稍后再发' } } });
    view([]);
    await userEvent.type(screen.getByRole('textbox'), '你好{Enter}');
    expect(calls[0]!.body).toEqual({ text: '你好' });
    expect(await screen.findByText('消息排队已满，请稍后再发')).toBeTruthy();
  });

  it('streams the reply, folds the thought, offers cancel while replying', async () => {
    seq = 0;
    const calls = mockApi({ [`POST /api/sessions/${S}/cancel`]: { status: 204 } });
    view([ev({ type: 'user.message', text: '问' }), ev({ type: 'thought.delta', text: '内部思考' }), ev({ type: 'message.delta', text: '回' }), ev({ type: 'message.delta', text: '答' })]);
    expect(screen.getByTestId('reply').textContent).toBe('回答');
    expect(screen.getByText('思考过程')).toBeTruthy();
    expect(screen.getByText('正在回复')).toBeTruthy();
    const stop = document.querySelector('.ant-sender-actions-btn-loading-button, [class*="loading"] button, button[class*="cancel"]') as HTMLElement | null;
    const button = stop ?? screen.getAllByRole('button').at(-1)!;
    await userEvent.click(button);
    expect(calls.some((c) => c.key === `POST /api/sessions/${S}/cancel`)).toBe(true);
  });

  it('turn.end reasons and turn.failed keep the input; terminal events make it read-only', () => {
    seq = 0;
    const { unmount } = view([ev({ type: 'user.message', text: 'a' }), ev({ type: 'turn.end', stopReason: 'max_tokens' }), ev({ type: 'user.message', text: 'b' }), ev({ type: 'turn.failed', message: '本轮处理失败' })]);
    expect(screen.getByText('达到长度上限')).toBeTruthy();
    expect(screen.getByText('本轮处理失败')).toBeTruthy();
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(screen.queryByTestId('readonly')).toBeNull();
    unmount();
    seq = 0;
    view([ev({ type: 'user.message', text: 'a' }), ev({ type: 'session.interrupted', reason: '内核实例异常，会话已中断，请新建会话' })]);
    expect(screen.getByTestId('notice').textContent).toContain('会话已中断');
    expect(screen.getByTestId('readonly')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('XSS: model output is shown as text, never as markup', () => {
    seq = 0;
    view([ev({ type: 'user.message', text: 'x' }), ev({ type: 'message.delta', text: '<img src=x onerror=alert(1)><script>alert(2)</script>' })]);
    expect(screen.getByTestId('reply').textContent).toBe('<img src=x onerror=alert(1)><script>alert(2)</script>');
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(document.querySelector('script')).toBeNull();
  });
});
