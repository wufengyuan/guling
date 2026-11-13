import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionBadge } from '../src/components/ConnectionBadge.tsx';

describe('REQ-CH-001 AC10 连接状态', () => {
  it('shows each state, the session-ended and forbidden reasons, and offers reconnecting after a drop', async () => {
    const { rerender } = render(<ConnectionBadge status="connecting" ended={undefined} />);
    expect(screen.getByText('连接中')).toBeTruthy();
    rerender(<ConnectionBadge status="reconnecting" ended={undefined} />);
    expect(screen.getByText('重连中')).toBeTruthy();
    rerender(<ConnectionBadge status="closed" ended="session-ended" />);
    expect(screen.getByText('已断开（会话已结束）')).toBeTruthy();
    rerender(<ConnectionBadge status="closed" ended="forbidden" />);
    expect(screen.getByText('您已无权访问该空间')).toBeTruthy();
    const onReconnect = vi.fn();
    rerender(<ConnectionBadge status="closed" ended="disconnected" onReconnect={onReconnect} />);
    await userEvent.click(screen.getByRole('button', { name: '重新连接' }));
    expect(onReconnect).toHaveBeenCalled();
  });
});
