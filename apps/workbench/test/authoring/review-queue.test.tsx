// Spec 043 AC11 / AC13: "待我审核" on the plugins page, with "在创作实例中试用".
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewQueue } from '../../src/authoring/ReviewQueue.tsx';
import { me, mockApi, renderWith, SPACE } from '../helpers.tsx';
import { VERSION_ID } from './fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const meta = (over: Record<string, unknown> = {}) => ({ source: 'tenant', versionId: VERSION_ID, entryId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', entryTitle: '合成回声', packageName: '@guling-e2e/authored-echo', version: '1.0.0', state: 'pending-review', rejectCode: null, submittedBy: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', reviewerId: me.member.id, fallbackReview: false, createdAt: '2026-11-19T00:00:00Z', decidedAt: null, sha256: 'ab'.repeat(32), ...over });

describe('规格 043 工作台：待我审核', () => {
  it('REQ-PLG-004 待我审核只列被分配给我的待审版本，并可在创作实例中试用', async () => {
    const calls = mockApi({
      'GET /api/admin/market/versions?state=pending-review': { body: [meta(), meta({ versionId: '13131313-1313-4131-8131-131313131313', entryTitle: '他人审核', reviewerId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })] },
      'POST /api/authoring/review-trials': { status: 202, body: { id: '79797979-7979-4979-8979-797979797979', origin: 'review', versionId: VERSION_ID, rootName: '@guling-e2e/authored-echo', sha256: 'ab'.repeat(32), effective: false } },
    });
    renderWith(<ReviewQueue spaceId={SPACE} memberId={me.member.id} />);
    const items = await screen.findAllByTestId('review-item');
    expect(items).toHaveLength(1);
    expect(items[0]!.textContent).toContain('合成回声');
    await userEvent.click(screen.getByTestId('review-try'));
    await vi.waitFor(() => expect(calls.find((c) => c.key === 'POST /api/authoring/review-trials')?.body).toEqual({ spaceId: SPACE, versionId: VERSION_ID }));
    expect(await screen.findByText('已加入你的创作实例试用集（重启后可用）')).toBeTruthy();
  });

  it('REQ-PLG-004 没有审核权限时不显示待我审核', async () => {
    mockApi({ 'GET /api/admin/market/versions?state=pending-review': { status: 403, body: { code: 'forbidden', message: '无权访问', traceId: 't' } } });
    const { container } = renderWith(<ReviewQueue spaceId={SPACE} memberId={me.member.id} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(container.textContent).toBe('');
  });
});
