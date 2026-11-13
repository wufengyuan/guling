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
    for (const t of ['启动中', '进行中', '已中断', '已结束', '新会话']) expect(screen.getByText(t)).toBeTruthy();
    const closeButtons = screen.getAllByRole('button', { name: '关闭会话' });
    expect(closeButtons).toHaveLength(2); // starting + active
    await userEvent.click(closeButtons[1]!);
    await userEvent.click(await screen.findByRole('button', { name: /确\s*定|OK/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith('b'));
  });
});
