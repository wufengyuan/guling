import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalList } from '../src/components/ApprovalList.tsx';
import { approval, mockApi, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const A = '66666666-6666-4666-8666-666666666666';

describe('REQ-CH-001 AC8 待办', () => {
  it('marks agent questions, answers with an option, refreshes afterwards', async () => {
    const calls = mockApi({ [`POST /api/approvals/${A}/decision`]: { body: approval({ status: 'answered' }) } });
    const onChanged = vi.fn();
    render(<ApprovalList approvals={[approval()] as never} sessions={[session({ title: '胸痛评估' })] as never} onChanged={onChanged} />);
    expect(screen.getByText('由 agent 提出')).toBeTruthy();
    expect(screen.getByText('胸痛评估')).toBeTruthy();
    expect(screen.getByText(/剩余 2\d 分钟/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '心内科' }));
    expect(calls[0]).toEqual({ key: `POST /api/approvals/${A}/decision`, body: { action: 'answer', text: '心内科' } });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('free-text answers and rejections; 409 and 503 show the server message', async () => {
    let n = 0;
    mockApi({
      [`POST /api/approvals/${A}/decision`]: () => (++n === 1 ? { status: 409, body: { code: 'conflict', message: '待办已超时' } } : { status: 503, body: { code: 'unavailable', message: '审计暂不可用，操作未生效，请稍后再试' } }),
    });
    const onChanged = vi.fn();
    render(<ApprovalList approvals={[approval({ options: [] })] as never} sessions={[]} onChanged={onChanged} />);
    await userEvent.type(screen.getByPlaceholderText('输入答复（1–2000 字）'), '神经内科');
    await userEvent.click(screen.getByRole('button', { name: '提交答复' }));
    expect(await screen.findByText('待办已超时')).toBeTruthy();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1)); // refreshed after the conflict
    await userEvent.click(screen.getByRole('button', { name: /拒\s*绝/ }));
    expect(await screen.findByText('审计暂不可用，操作未生效，请稍后再试')).toBeTruthy();
    expect(screen.getByText('会话 55555555')).toBeTruthy(); // session not in the list: short id label
  });

  it('AC9: shows the sensitive-data warning; write to-dos are read-only', () => {
    render(<ApprovalList approvals={[approval({ sensitiveHint: true }), approval({ id: '77777777-7777-4777-8777-777777777777', kind: 'write', question: '写入医嘱' })] as never} sessions={[]} onChanged={() => undefined} />);
    expect(screen.getByTestId('sensitive').textContent).toContain('请勿在答复中填写身份证号');
    expect(screen.getByText('写操作审批（暂不支持在工作台处理）')).toBeTruthy();
  });
});
