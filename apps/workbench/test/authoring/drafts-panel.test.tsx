// Spec 043 AC9 / AC13: the drafts panel — trial set, drafts with reasons, the residue note and "重置创作实例" (twice confirmed).
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DraftsPanel } from '../../src/authoring/DraftsPanel.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { instance } from '../wb-fixtures.ts';
import { DRAFT2, SESSION, trialSet } from './fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const routes = { [`GET /api/authoring/sessions/${SESSION}/trials`]: { body: trialSet() }, 'GET /api/authoring/submissions': { body: { submissions: [] } }, 'GET /api/me/instances': { body: [instance({ id: 'pa-1', instanceClass: 'authoring', purpose: 'clinical' })] } };

describe('规格 043 工作台：草稿面板', () => {
  it('REQ-CH-008 创作会话显示创作（仅你可见）与草稿面板', async () => {
    mockApi(routes);
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    await screen.findAllByTestId('draft-row');
    const trials = screen.getByTestId('trial-set');
    expect(trials.textContent).toContain('@guling-e2e/authored-echo');
    expect(trials.textContent).toContain('重启后可用');
    const rows = screen.getAllByTestId('draft-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('abababababab');
    expect(rows[0]!.textContent).toContain('扫描通过');
    expect(rows[1]!.textContent).toContain('目录中有凭据、数据、文档或压缩文件');
    expect(rows[1]!.textContent).toContain('plugins/bad/data.CSV');
    expect(screen.getByTestId('restart-authoring')).toBeTruthy();
  });

  it('REQ-CH-008 草稿面板说明残留并提供重置创作实例（二次确认）', async () => {
    const calls = mockApi({ ...routes, [`POST /api/authoring/sessions/${SESSION}/reset`]: { status: 202, body: {} }, [`DELETE /api/authoring/drafts/${DRAFT2}`]: { status: 204 } });
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    expect((await screen.findByTestId('residue-note')).textContent).toContain('移除或替换草稿不会清理它在创作实例中留下的内容');
    await userEvent.click(screen.getByTestId('reset-authoring'));
    // the first confirmation only opens the second
    await userEvent.click(await screen.findByRole('button', { name: '继续重置' }));
    expect(calls.some((c) => c.key.endsWith('/reset'))).toBe(false);
    await userEvent.click(await screen.findByTestId('reset-confirm-2'));
    await vi.waitFor(() => expect(calls.find((c) => c.key === `POST /api/authoring/sessions/${SESSION}/reset`)?.body).toEqual({ confirm: true }));
    // removing a draft
    await userEvent.click(within(screen.getAllByTestId('draft-row')[1]!).getByTestId('draft-remove'));
    await vi.waitFor(() => expect(calls.some((c) => c.key === `DELETE /api/authoring/drafts/${DRAFT2}`)).toBe(true));
  });
});
