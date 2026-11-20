// Spec 043 AC10 / AC13: the "提交到市场" dialog — plugin directories, opaque fallback candidate, the source-visibility
// notice, progress and failure reasons (never the hit text).
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubmitDialog } from '../../src/authoring/SubmitDialog.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { DRAFT, SESSION, draft } from './fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const dirs = { [`GET /api/authoring/sessions/${SESSION}/plugin-dirs`]: { body: { dirs: [{ path: 'plugins/authored-echo', name: '@guling-e2e/authored-echo', version: '1.0.0' }], partial: false } } };

async function fill() {
  await userEvent.click(await screen.findByLabelText('插件目录'));
  await userEvent.click(await screen.findByText('plugins/authored-echo（@guling-e2e/authored-echo@1.0.0）'));
  await userEvent.type(screen.getByLabelText('标题'), '合成回声');
  await userEvent.type(screen.getByLabelText('说明'), '合成的回声插件');
  await userEvent.click(screen.getByLabelText('审核人'));
}

describe('规格 043 工作台：提交到市场', () => {
  it('REQ-CH-008 提交到市场对话框列出插件目录并显示进度与失败原因', async () => {
    let polls = 0;
    const calls = mockApi({
      ...dirs,
      [`GET /api/authoring/reviewer-candidates?spaceId=${SPACE}`]: { body: { candidates: [{ candidateId: 'platform-fallback', displayName: '平台审核（兜底）', fallback: true }] } },
      'POST /api/authoring/submissions': { status: 202, body: draft({ purpose: 'submit', state: 'packing' }) },
      [`GET /api/authoring/drafts/${DRAFT}`]: () => (polls++ === 0 ? { body: draft({ purpose: 'submit', state: 'scanning' }) } : { body: draft({ purpose: 'submit', state: 'rejected', codes: ['sensitive-root'], findings: [{ package: '@guling-e2e/authored-echo@1.0.0', location: 'index.js', rule: 'phone', count: 1 }] }) }),
    });
    renderWith(<SubmitDialog open sessionId={SESSION} spaceId={SPACE} onClose={() => undefined} pollMs={20} />);
    expect(screen.getByTestId('submit-notice').textContent).toBe('提交的全部源码对审核人可见；发布后对本单位所有成员可见。');
    await fill();
    await userEvent.click(await screen.findByText('平台审核（兜底）'));
    await userEvent.click(screen.getByTestId('submit-ok'));
    await vi.waitFor(() => expect(calls.find((c) => c.key === 'POST /api/authoring/submissions')?.body).toEqual({ sessionId: SESSION, path: 'plugins/authored-echo', entry: { title: '合成回声', description: '合成的回声插件', categories: [], labels: [] }, reviewer: 'platform-fallback' }));
    const failed = await screen.findByTestId('submit-failed', {}, { timeout: 3000 });
    expect(failed.textContent).toContain('插件中发现疑似敏感信息');
    expect(failed.textContent).toContain('index.js');
    expect(failed.textContent).toContain('phone');
  });

  it('REQ-CH-008 提交成功后显示进入入库检查；审核人只列本租户的其他租户管理员', async () => {
    mockApi({
      ...dirs,
      [`GET /api/authoring/reviewer-candidates?spaceId=${SPACE}`]: { body: { candidates: [{ candidateId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', displayName: '王管理员', fallback: false }] } },
      'POST /api/authoring/submissions': { status: 202, body: draft({ purpose: 'submit', state: 'packing' }) },
      [`GET /api/authoring/drafts/${DRAFT}`]: { body: draft({ purpose: 'submit', state: 'submitted', versionId: '12121212-1212-4121-8121-121212121212' }) },
    });
    renderWith(<SubmitDialog open sessionId={SESSION} spaceId={SPACE} onClose={() => undefined} pollMs={20} />);
    await fill();
    expect(screen.queryByText('平台审核（兜底）')).toBeNull();
    await userEvent.click(await screen.findByText('王管理员'));
    await userEvent.click(screen.getByTestId('submit-ok'));
    expect((await screen.findByTestId('submit-done', {}, { timeout: 3000 })).textContent).toContain('已提交，进入入库检查');
  });
});
