// Spec 045 T006 (AC1): the grouped menu by role (display only), the platform area only for platform admins, "市场审核" only
// for tenant admins, badges, and a route the caller may not use shows a message without requesting that page's data.
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConsoleApp from '../../src/console/ConsoleApp.tsx';
import { SPACE, me, mockApi, renderWith } from '../helpers.tsx';

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '#/');
});
const withRoles = (tenantRoles: string[], spaces = me.spaces, platformAdmin = false) => ({ ...me, member: { ...me.member, tenantRoles, platformAdmin }, spaces });
const groups = () => [...screen.getByRole('menu', { name: '管理菜单' }).querySelectorAll('.ant-menu-item-group-title')].map((g) => g.textContent);
const labels = () => within(screen.getByRole('menu', { name: '管理菜单' })).getAllByRole('menuitem').map((i) => i.textContent);
const ID = '0f0e0d0c-0b0a-4908-8706-050403020100';

describe('AC1 控制台外壳', () => {
  it('REQ-CH-009 控制台菜单按角色分组且平台区只对平台管理员显示', async () => {
    const mine = { versionId: ID, entryId: ID, entryTitle: '合成', packageName: 'p', version: '1.0.0', state: 'pending-review', rejectCode: null, submittedBy: 'x', reviewerId: me.member.id, fallbackReview: false, createdAt: '2026-11-21T00:00:00Z', decidedAt: null, sha256: '0'.repeat(64), source: 'tenant' };
    mockApi({
      'GET /api/admin/members': { body: [] },
      'GET /api/admin/market/versions?state=pending-review': { body: [mine, { ...mine, versionId: 'other', reviewerId: 'someone' }] },
      'GET /api/platform/market/tenant-reviews': { body: [{ ...mine, fallbackReview: true }] },
      'GET /api/platform/market/package-requests': { body: [{}, {}] },
      'GET /api/platform/market/package-decisions': { body: [{ status: 'awaiting-confirmation' }, { status: 'effective' }] },
      'GET /api/platform/market/revocation-requests': { body: [{ resolvedAt: null }, { resolvedAt: '2026-11-20T00:00:00Z' }] },
      'GET /api/break-glass?review=pending&limit=200': { body: [] },
    });
    // Tenant admin: groups without the platform area.
    const ta = renderWith(<ConsoleApp me={withRoles(['tenant_admin']) as never} />);
    // Spec 056: the menu grouped by the control plane's modules; the overview is the default landing page.
    expect(groups()).toEqual(['总览', '组织 · 空间 · 成员', '数据与插件权限', '插件 · 连接器注册', '模型', '知识与记忆', 'Agent 与质量', '审批与运行', '其他']);
    expect(labels()).toEqual(expect.arrayContaining(['控制面总览', '数据权限策略', '插件权限', '知识库', '记忆管理', '评测与反馈', '产物中心', '审批与人工确认', '运行时与版本']));
    await waitFor(() => expect(screen.getByTestId('menu-count-review').textContent).toBe('市场审核1'));
    expect(labels()).not.toContain('兜底审核');
    ta.unmount();
    // Space owner: no review queue, no platform area.
    const owner = renderWith(<ConsoleApp me={withRoles([], [{ ...me.spaces[0]!, id: SPACE, roles: ['space_owner'] }]) as never} />);
    expect(labels().some((l) => l?.startsWith('市场审核'))).toBe(false);
    expect(labels()).toEqual(expect.arrayContaining(['已安装插件', '空间数据插件', '控制面总览', '插件权限', '审批与人工确认', '运行时与版本']));
    expect(labels()).not.toContain('个人实例与名额');
    expect(groups()).not.toContain('平台');
    owner.unmount();
    // Auditor.
    const aud = renderWith(<ConsoleApp me={withRoles(['auditor'], []) as never} />);
    expect(labels()).toEqual(['控制面总览', '组织架构', '权限说明', '数据权限策略', '紧急访问', '审计']);
    aud.unmount();
    // Platform admin without tenant roles: the platform area with badges, no tenant review queue; fallback review only there.
    renderWith(<ConsoleApp me={withRoles([], [], true) as never} />);
    expect(groups()).toContain('平台');
    expect(await screen.findByText('平台市场审核')).toBeTruthy();
    expect(labels().some((l) => l?.startsWith('市场审核'))).toBe(false);
    await waitFor(() => expect(screen.getByTestId('menu-count-fallback').textContent).toBe('兜底审核1'));
    await waitFor(() => expect(screen.getByTestId('menu-count-decisions').textContent).toBe('包决定3'));
    await waitFor(() => expect(screen.getByTestId('menu-count-revocations').textContent).toBe('撤回请求1'));
  });

  it('REQ-CH-009 普通成员不显示控制台，无权路由不发请求', async () => {
    const calls = mockApi({ 'GET /api/break-glass?review=pending&limit=200': { body: [] } });
    const m = renderWith(<ConsoleApp me={withRoles([], [{ ...me.spaces[0]!, roles: ['member'] }]) as never} />);
    expect(screen.getByText('您没有管理权限')).toBeTruthy();
    m.unmount();
    // A space owner opening a platform page or a tenant review page: a message, no request for that page's data.
    history.replaceState(null, '', `#/console/review/tenant/${ID}`);
    const o = renderWith(<ConsoleApp me={withRoles([], [{ ...me.spaces[0]!, id: SPACE, roles: ['space_owner'] }]) as never} />);
    expect(await screen.findByText('您没有该页面的权限')).toBeTruthy();
    o.unmount();
    history.replaceState(null, '', '#/console/package-decisions');
    renderWith(<ConsoleApp me={withRoles(['tenant_admin']) as never} />);
    expect(await screen.findByText('您没有该页面的权限')).toBeTruthy();
    history.replaceState(null, '', '#/console/no-such-page');
    expect(calls.some((c) => c.key.includes(`/versions/${ID}`) || c.key.includes('package-decisions'))).toBe(false);
  });
});
