// 2026-11-26 (DSH composer, user report): a message typed during a running turn is queued ("排队中", removable) and
// sent right after the turn; an empty input keeps the stop button.
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/components/Conversation.tsx';
import type { SessionEvent } from '../src/events/types.ts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { mockApi, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const S = '55555555-5555-4555-8555-555555555555';
let seq = 0;
const ev = (e: Record<string, unknown>) => ({ seq: ++seq, at: '2026-11-26T00:00:00Z', ...e }) as SessionEvent;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const conv = (events: SessionEvent[]) => (
  <QueryClientProvider client={client}>
    <Conversation session={session() as never} events={events} selectedTool={undefined} onSelectTool={() => undefined} />
  </QueryClientProvider>
);
const renderWith = (ui: ReturnType<typeof conv>) => render(ui);
const stopButton = () => document.querySelector('.ant-sender-actions-btn-loading-button, [class*="loading-button"]');

describe('运行中发送：排队', () => {
  it('empty input keeps the stop button; typed text turns it into send; Enter queues and the queued message goes after the turn', async () => {
    seq = 0;
    const calls = mockApi({ [`POST /api/sessions/${S}/messages`]: { status: 202, body: { queued: 1 } } });
    const running = [ev({ type: 'user.message', text: '第一问' }), ev({ type: 'message.delta', text: '回答中' })];
    const { rerender } = renderWith(conv(running));
    expect(stopButton()).not.toBeNull();
    await userEvent.type(screen.getByRole('textbox'), '开发完成了吗');
    // Text typed during the turn: the button sends, no longer stops.
    expect(stopButton()).toBeNull();
    await userEvent.type(screen.getByRole('textbox'), '{Enter}');
    expect(screen.getByTestId('queued-chip').textContent).toContain('排队中');
    expect(screen.getByTestId('queued-chip').textContent).toContain('开发完成了吗');
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    expect(calls.filter((c) => c.key === `POST /api/sessions/${S}/messages`)).toHaveLength(0);
    expect(stopButton()).not.toBeNull();
    // The turn ends: the queued message is sent and its chip goes.
    act(() => rerender(conv([...running, ev({ type: 'turn.end', stopReason: 'end_turn' })])));
    await waitFor(() => expect(calls.filter((c) => c.key === `POST /api/sessions/${S}/messages`)).toHaveLength(1));
    expect(calls.find((c) => c.key === `POST /api/sessions/${S}/messages`)!.body).toEqual({ text: '开发完成了吗' });
    expect(screen.queryByTestId('queued-chip')).toBeNull();
  });

  it('a queued message can be removed before it is sent; two queued messages go one turn at a time', async () => {
    seq = 0;
    const calls = mockApi({ [`POST /api/sessions/${S}/messages`]: { status: 202, body: { queued: 1 } } });
    const running = [ev({ type: 'user.message', text: '问' })];
    const { rerender } = renderWith(conv(running));
    const box = screen.getByRole('textbox');
    await userEvent.type(box, '甲{Enter}');
    await userEvent.type(box, '乙{Enter}');
    await userEvent.type(box, '丙{Enter}');
    expect(screen.getAllByTestId('queued-chip')).toHaveLength(3);
    await userEvent.click(screen.getAllByTestId('queued-remove')[1]!);
    expect(screen.getAllByTestId('queued-chip').map((c) => c.textContent)).toEqual(['排队中甲', '排队中丙']);
    const ended = [...running, ev({ type: 'turn.end', stopReason: 'end_turn' })];
    act(() => rerender(conv(ended)));
    await waitFor(() => expect(calls.filter((c) => c.key === `POST /api/sessions/${S}/messages`)).toHaveLength(1));
    // The second waits: its predecessor's turn has not started and ended yet.
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.filter((c) => c.key === `POST /api/sessions/${S}/messages`)).toHaveLength(1);
    const second = [...ended, ev({ type: 'user.message', text: '甲' })];
    act(() => rerender(conv(second)));
    act(() => rerender(conv([...second, ev({ type: 'turn.end', stopReason: 'end_turn' })])));
    await waitFor(() => expect(calls.filter((c) => c.key === `POST /api/sessions/${S}/messages`).map((c) => (c.body as { text: string }).text)).toEqual(['甲', '丙']));
  });

  it('with no turn running Enter sends at once (no queue)', async () => {
    seq = 0;
    const calls = mockApi({ [`POST /api/sessions/${S}/messages`]: { status: 202, body: { queued: 1 } } });
    renderWith(conv([]));
    await userEvent.type(screen.getByRole('textbox'), '你好{Enter}');
    expect(calls[0]!.body).toEqual({ text: '你好' });
    expect(screen.queryByTestId('queued-chip')).toBeNull();
  });
});
