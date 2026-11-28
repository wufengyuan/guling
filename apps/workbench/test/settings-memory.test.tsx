// Spec 056 package C, P1: 设置 › 我的记忆 — personal items managed by the member, "建议为空间记忆" proposes a space
// candidate, and the current space's memory is listed. Synthetic data only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsPage } from '../src/settings/SettingsPage.tsx';
import { me, mockApi, renderWith, SPACE } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const mine = {
  id: '99999999-9999-4999-8999-999999999999', scope: 'member', spaceId: null, status: 'confirmed', source: 'manual', content: '回答尽量简短（合成）',
  proposedBy: me.member.id, proposedByName: '李医生', confirmedBy: me.member.id, createdAt: '2026-11-28T00:00:00Z', confirmedAt: '2026-11-28T00:00:00Z',
  updatedAt: '2026-11-28T00:00:00Z', revision: 1, mine: true, canConfirm: false, canEdit: true,
};

describe('REQ-MEM-003 设置 › 我的记忆（规格 056 包 C P1）', () => {
  it('REQ-MEM-003 管理个人记忆，并把一条建议为空间记忆', async () => {
    const calls = mockApi({
      'GET /api/memory?scope=member': { body: [mine] },
      [`GET /api/memory?scope=space&spaceId=${SPACE}`]: { body: [] },
      'POST /api/memory': (body) => ({ status: 201, body: { ...mine, id: '12121212-1212-4212-8212-121212121212', scope: 'space', spaceId: SPACE, status: 'candidate', source: 'suggested', content: (body as { content: string }).content, confirmedBy: null, confirmedAt: null } }),
      'DELETE /api/memory/99999999-9999-4999-8999-999999999999': { status: 204 },
    });
    renderWith(<SettingsPage spaceId={SPACE} me={me as never} initial="memory" />);
    const personal = await screen.findByTestId('memory-list-member');
    const row = await within(personal).findByTestId('memory-item');
    expect(within(row).getByText('回答尽量简短（合成）')).toBeTruthy();
    await userEvent.click(within(row).getByRole('button', { name: '建议为空间记忆' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/memory')).toBe(true));
    expect(calls.find((c) => c.key === 'POST /api/memory')!.body).toEqual({ scope: 'space', content: '回答尽量简短（合成）', spaceId: SPACE });
    // A member (not the owner) proposes candidates in the space list.
    const space = screen.getByTestId('memory-list-space');
    expect(within(space).getByRole('button', { name: /提出候选/ })).toBeTruthy();
    expect(screen.getByText(/需要空间负责人确认/)).toBeTruthy();
    expect(screen.getByRole('tab', { name: /我的记忆/ })).toBeTruthy();
  });
});
