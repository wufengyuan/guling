import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SessionList } from '../src/components/SessionList.tsx';
import { SPACE, SPACE2, session } from './helpers.tsx';

describe('REQ-CH-001 AC3 会话列表', () => {
  it('shows this space only, all four statuses, "新会话" for untitled, and closes active sessions', async () => {
    const onClose = vi.fn();
    const sessions = [
      session({ id: 'a', status: 'starting' }),
      session({ id: 'b', status: 'active', title: '胸痛' }),
      session({ id: 'c', status: 'interrupted', title: '复诊' }),
      session({ id: 'd', status: 'closed', title: '已结束的' }),
      session({ id: 'e', spaceId: SPACE2, title: '别的空间' }),
    ];
    render(<SessionList sessions={sessions as never} spaceId={SPACE} selectedId={undefined} onSelect={() => undefined} onClose={onClose} />);
    expect(screen.queryByText('别的空间')).toBeNull();
    for (const t of ['启动中', '已中断', '已结束', '新会话']) expect(screen.getByText(t)).toBeTruthy();
    // An active session is a green dot (DSH), named for assistive technology.
    expect(screen.getAllByRole('img', { name: '进行中' })).toHaveLength(1);
    const closeButtons = screen.getAllByRole('button', { name: '关闭会话' });
    expect(closeButtons).toHaveLength(2); // starting + active
    await userEvent.click(closeButtons[1]!);
    await userEvent.click(await screen.findByRole('button', { name: /确\s*定|OK/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('b'));
  });
});

describe('REQ-TEN-005 REQ-TEN-007 规格 017 AC1 / AC15 用途与紧急访问标记', () => {
  it('shows each session\'s purpose and a red mark only while break-glass is active', () => {
    const future = new Date(Date.now() + 10 * 60_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    const sessions = [
      session({ id: 'a', title: '抢救', breakGlass: { id: 'b1', sessionId: 'a', expiresAt: future }, breakGlassUsed: true }),
      session({ id: 'b', title: '已过期', purpose: 'research', breakGlass: { id: 'b2', sessionId: 'b', expiresAt: past }, breakGlassUsed: true }),
      session({ id: 'c', title: '质控', purpose: 'qc_audit' }),
    ];
    render(<SessionList sessions={sessions as never} spaceId={SPACE} selectedId={undefined} onSelect={() => undefined} onClose={() => undefined} defaultPurpose="clinical" />);
    // Spec 042 2026-11-23: the purpose is shown only where it differs from the space's default.
    expect(screen.getAllByTestId('session-purpose').map((t) => t.textContent)).toEqual(['科研', '质控审计']);
    const marks = screen.getAllByTestId('session-break-glass');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.closest('[role="listitem"]')!.textContent).toContain('抢救');
    expect(marks[0]!.getAttribute('aria-label')).toBe('紧急访问中');
  });
});

