import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalList } from '../src/components/ApprovalList.tsx';
import { approval, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

describe('REQ-CH-001 preset 会话的待办（规格 036 AC11）', () => {
  it('REQ-CH-001 preset 会话的待办卡片显示 agent 与版本', () => {
    render(
      <ApprovalList
        approvals={[approval({ kind: 'write', agent: { title: '出院小结助手', revision: 3, trial: false } }), approval({ id: '77777777-7777-4777-8777-777777777777', agent: { title: '草稿助手', revision: null, trial: true } }), approval({ id: '55555555-5555-4555-8555-555555555555', agent: null })] as never}
        sessions={[session()] as never}
        onChanged={() => undefined}
      />,
    );
    const labels = screen.getAllByTestId('todo-agent').map((e) => e.textContent);
    expect(labels).toEqual(['本会话使用 agent 出院小结助手 第 3 版', '本会话使用草稿试跑：草稿助手']);
  });
});
