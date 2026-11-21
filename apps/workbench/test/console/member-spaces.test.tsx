// Spec 045 T006 (AC2): a member's spaces and roles composed from listSpaces and each space's members; any failure is an
// error for the whole drawer (no partial result); at most four requests in flight.
import { screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemberSpacesDrawer, mapLimit } from '../../src/console/members/MemberSpaces.tsx';
import { mockApi, renderWith } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const spaces = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, name: `空间${i}`, status: 'active', configRevision: 1 }));

describe('AC2 成员的空间与角色', () => {
  it('REQ-CH-009 成员的空间与角色由既有接口组合且任一失败即整体报错', async () => {
    const routes: Record<string, { status?: number; body?: unknown }> = { 'GET /api/admin/spaces': { body: spaces } };
    for (const s of spaces) routes[`GET /api/admin/spaces/${s.id}/members`] = { body: s.id === 's2' || s.id === 's4' ? [{ spaceId: s.id, memberId: M, roles: s.id === 's2' ? ['space_owner'] : ['member'], login: 'x', displayName: 'x' }] : [] };
    mockApi(routes);
    const ok = renderWith(<MemberSpacesDrawer member={{ id: M, displayName: '张医生' }} onClose={() => undefined} />);
    expect(await screen.findByText('空间2')).toBeTruthy();
    expect(screen.getByText('空间4')).toBeTruthy();
    expect(screen.queryByText('空间0')).toBeNull();
    expect(screen.getByText('空间负责人')).toBeTruthy();
    ok.unmount();
    vi.unstubAllGlobals();
    mockApi({ ...routes, 'GET /api/admin/spaces/s3/members': { status: 503, body: { code: 'unavailable', message: '暂不可用' } } });
    renderWith(<MemberSpacesDrawer member={{ id: M, displayName: '张医生' }} onClose={() => undefined} />);
    expect(await screen.findByTestId('member-spaces-error')).toBeTruthy();
    expect(screen.queryByText('空间2')).toBeNull();
  });

  it('REQ-CH-009 并发不超过 4', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit(Array.from({ length: 10 }, (_, i) => i), 4, async (i) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return i * 2;
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(out).toEqual(Array.from({ length: 10 }, (_, i) => i * 2));
  });
});
