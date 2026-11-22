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

  it('AC9: shows the sensitive-data warning', () => {
    render(<ApprovalList approvals={[approval({ sensitiveHint: true })] as never} sessions={[]} onChanged={() => undefined} />);
    expect(screen.getByTestId('sensitive').textContent).toContain('请勿在答复中填写身份证号');
  });

  it('REQ-APR-001 写操作待办（规格 010 AC8）: approve or reject, no free-text answer', async () => {
    const W = '77777777-7777-4777-8777-777777777777';
    const calls = mockApi({
      [`POST /api/approvals/${W}/decision`]: { body: approval({ id: W, kind: 'write', status: 'approved' }) },
      // Spec 023 (security review M2): every pending write card asks; nothing to show → the approver attests.
      [`POST /api/approvals/${W}/handle-reveals`]: { body: { results: [], hideAfterSeconds: 120 } },
    });
    const changed = vi.fn();
    render(<ApprovalList approvals={[approval({ id: W, kind: 'write', question: '工具：医嘱草稿\n参数：{"drug":"阿司匹林"}' })] as never} sessions={[]} onChanged={changed} />);
    expect(screen.getByText('写操作审批')).toBeTruthy();
    expect(screen.queryByPlaceholderText('输入答复（1–2000 字）')).toBeNull();
    await screen.findByTestId('todo-verify');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: '同意执行' }));
    await waitFor(() => expect(calls.find((c) => c.key === `POST /api/approvals/${W}/decision`)?.body).toEqual({ action: 'approve', attestation: 'verified-in-source-system' }));
    expect(changed).toHaveBeenCalled();
  });
});

describe('REQ-APR-005 内核权限卡片（规格 040 AC10）', () => {
  it('REQ-APR-005 内核权限卡片显示由实例报告与允许一次 / 拒绝', async () => {
    const calls = mockApi({ [`POST /api/approvals/${A}/decision`]: { body: approval({ kind: 'kernel-permission', status: 'approved' }) } });
    const onChanged = vi.fn();
    render(<ApprovalList approvals={[approval({ kind: 'kernel-permission', title: 'bash', toolName: 'bash', reportedBy: 'instance', question: 'command: touch /tmp/x（合成）', options: ['允许一次', '拒绝'] })] as never} sessions={[]} onChanged={onChanged} />);
    expect(screen.getByText('内核权限请求：bash')).toBeTruthy();
    expect(screen.getByText('由实例报告')).toBeTruthy();
    expect(screen.getByText('command: touch /tmp/x（合成）')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '允许一次' }));
    expect(calls[0]).toEqual({ key: `POST /api/approvals/${A}/decision`, body: { action: 'allow-once' } });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /拒\s*绝/ })).toBeTruthy();
  });
});
