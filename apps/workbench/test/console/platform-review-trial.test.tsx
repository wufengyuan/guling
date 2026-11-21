// Spec 049 AC6 (T008): the platform review page offers "在创作实例中试用" to the current reviewer of a pending version (request
// with `source: 'platform'`, Chinese texts for the refusal codes), the tenant's platform review trial list (candidates only
// platform admins, confirmations, request bodies) and the taint badge on the tenant review page. Synthetic fixtures only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api/client.ts';
import { GRANT_CONFIRM, PlatformReviewTrialList, REVOKE_CONFIRM } from '../../src/console/InstancesPage.tsx';
import { REVIEW_TRIAL_ERRORS, ReviewPage, reviewTrialErrorText } from '../../src/console/market/ReviewPage.tsx';
import { me, mockApi, renderWith } from '../helpers.tsx';
import { ME, OTHER, PA, VID, content, meta } from './market-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const platformMe = { ...me, member: { ...me.member, id: ME, tenantRoles: [], platformAdmin: true } };
const platformAccess = { tenantAdmin: false, platform: true };
const URL = `/api/platform/market/versions/${VID}`;

describe('规格 049 AC6 平台审核页的试用', () => {
  it('REQ-CH-009 平台版本的当前审核人在审核页看到在创作实例中试用', async () => {
    const calls = mockApi({ [`GET ${URL}`]: { body: { meta: meta({ source: 'platform', origin: 'import' }), content: content() } }, 'POST /api/authoring/review-trials': { status: 202, body: {} } });
    renderWith(<ReviewPage source="platform" versionId={VID} me={platformMe as never} access={platformAccess} />);
    const button = (await screen.findByTestId('trial')) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.queryByTestId('no-trial')).toBeNull();
    await userEvent.click(button);
    await userEvent.click(within(await screen.findByTestId('trial-space')).getByRole('combobox'));
    await userEvent.click(await screen.findByText('心内科'));
    await userEvent.click(screen.getByTestId('trial-confirm'));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /api/authoring/review-trials')?.body).toEqual({ spaceId: me.spaces[0]!.id, versionId: VID, source: 'platform' }));
    expect((await screen.findAllByText('已加入试用集，在工作台新建创作会话即可试用')).length).toBeGreaterThan(0);
  });

  it('REQ-CH-009 非审核人或非待审时试用按钮不可用并说明原因', async () => {
    for (const [m, why] of [[meta({ source: 'platform', reviewerId: PA }), '你不是该版本的审核人'], [meta({ source: 'platform', state: 'returned' }), '版本不在待审核状态']] as const) {
      mockApi({ [`GET ${URL}`]: { body: { meta: m, content: content() } } });
      const r = renderWith(<ReviewPage source="platform" versionId={VID} me={platformMe as never} access={platformAccess} />);
      expect(((await screen.findByTestId('trial')) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId('decision-block').textContent).toBe(why);
      r.unmount();
      vi.unstubAllGlobals();
    }
  });

  it('REQ-CH-009 平台审核试用的四个拒绝码各有中文说明，冲突列出名@版本', () => {
    for (const code of ['review-trial-not-allowed', 'review-trial-build-required', 'review-trial-unavailable', 'review-trial-conflict']) {
      expect(REVIEW_TRIAL_ERRORS[code], code).toMatch(/[一-龥]/);
      expect(reviewTrialErrorText(new ApiError(409, code, 'x'))).toContain(REVIEW_TRIAL_ERRORS[code]!);
    }
    expect(reviewTrialErrorText(new ApiError(409, 'review-trial-not-allowed', 'x'))).toBe('本单位未把你列入平台审核试用名单，请联系本单位租户管理员');
    expect(reviewTrialErrorText(new ApiError(409, 'review-trial-conflict', 'x', ['@guling-fixture/mcp-util@1.0.0']))).toBe('该版本的包与本单位可用的插件同名同版本但内容不同：@guling-fixture/mcp-util@1.0.0');
  });

  it('REQ-CH-009 没有可用于创作的空间时说明原因', async () => {
    mockApi({ [`GET ${URL}`]: { body: { meta: meta({ source: 'platform' }), content: content() } } });
    renderWith(<ReviewPage source="platform" versionId={VID} me={{ ...platformMe, spaces: [] } as never} access={platformAccess} />);
    await userEvent.click(await screen.findByTestId('trial'));
    expect((await screen.findByTestId('trial-no-space')).textContent).toContain('你在本单位没有可用于创作的空间');
  });
});

describe('规格 049 安全审查 L2 晋升版本的污染标记', () => {
  it('REQ-PLG-005 晋升审核污染的创作版本时平台审核页显示污染标记', async () => {
    mockApi({ [`GET ${URL}`]: { body: { meta: meta({ source: 'platform', origin: 'promotion', sourceReviewTainted: true }), content: content() } } });
    const r = renderWith(<ReviewPage source="platform" versionId={VID} me={platformMe as never} access={platformAccess} />);
    expect((await screen.findByTestId('review-tainted')).textContent).toContain('晋升自审核污染期间打包的对话创作版本');
    r.unmount();
    vi.unstubAllGlobals();
    mockApi({ [`GET ${URL}`]: { body: { meta: meta({ source: 'platform', origin: 'promotion', sourceReviewTainted: false }), content: content() } } });
    renderWith(<ReviewPage source="platform" versionId={VID} me={platformMe as never} access={platformAccess} />);
    await screen.findByTestId('review-page');
    expect(screen.queryByTestId('review-tainted')).toBeNull();
  });
});

describe('规格 049 AC6 租户审核页的污染标记', () => {
  it('REQ-CH-009 租户审核页显示审核污染期间打包的标记', async () => {
    const asAdmin = { ...me, member: { ...me.member, id: ME, tenantRoles: ['tenant_admin'], platformAdmin: false } };
    mockApi({ [`GET /api/admin/market/versions/${VID}`]: { body: { meta: meta({ origin: 'authoring', sourceReviewTainted: true }), content: content() } }, 'GET /api/admin/members': { body: [] } });
    const r = renderWith(<ReviewPage source="tenant" versionId={VID} me={asAdmin as never} access={{ tenantAdmin: true, platform: false }} />);
    expect((await screen.findByTestId('review-tainted')).textContent).toBe('该版本打包时作者的创作实例装有审核试用项，打包内容可能被审核中的代码改写过');
    r.unmount();
    vi.unstubAllGlobals();
    mockApi({ [`GET /api/admin/market/versions/${VID}`]: { body: { meta: meta({ origin: 'authoring', sourceReviewTainted: false }), content: content() } }, 'GET /api/admin/members': { body: [] } });
    renderWith(<ReviewPage source="tenant" versionId={VID} me={asAdmin as never} access={{ tenantAdmin: true, platform: false }} />);
    await screen.findByTestId('review-page');
    expect(screen.queryByTestId('review-tainted')).toBeNull();
  });
});

const settings = (list: string[]) => ({ tenantMax: null, memberMax: 3, idleMinutes: 30, diskQuotaMiB: null, platformReviewTrialMembers: list });
describe('规格 049 AC6 平台审核试用名单', () => {
  const members = [
    { id: PA, login: 'pa-login', displayName: '平台管理员甲', tenantRoles: [], platformAdmin: true, status: 'active', ssoEnabled: false },
    { id: OTHER, login: 'doc-login', displayName: '普通医生', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false },
    { id: ME, login: 'pb-login', displayName: '平台管理员乙', tenantRoles: ['tenant_admin'], platformAdmin: true, status: 'active', ssoEnabled: false },
  ];

  it('REQ-CH-009 租户管理员维护平台审核试用名单，加入须确认代码可能来自其他单位', async () => {
    const calls = mockApi({ 'GET /api/admin/tenant/personal-instances': { body: settings([ME]) }, 'GET /api/admin/members': { body: members }, 'PUT /api/admin/tenant/personal-instances': (b) => ({ body: b }) });
    renderWith(<PlatformReviewTrialList />);
    const list = await screen.findByTestId('platform-review-trial-list');
    await waitFor(() => expect(list.textContent).toContain('平台管理员乙'));
    expect(list.textContent).toContain('pb-login');
    // candidates: active platform admins not yet in the list
    await userEvent.click(within(screen.getByTestId('review-trial-candidate')).getByRole('combobox'));
    expect(await screen.findByText('平台管理员甲（pa-login）')).toBeTruthy();
    expect(screen.queryByText('普通医生（doc-login）')).toBeNull();
    await userEvent.click(screen.getByText('平台管理员甲（pa-login）'));
    await userEvent.click(screen.getByTestId('review-trial-grant'));
    expect(await screen.findByText(GRANT_CONFIRM)).toBeTruthy();
    expect(GRANT_CONFIRM).toContain('这些代码可能经晋升来自其他单位');
    expect(calls.some((c) => c.key === 'PUT /api/admin/tenant/personal-instances')).toBe(false);
    await userEvent.click(await screen.findByTestId('review-trial-grant-confirm'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/admin/tenant/personal-instances')?.body).toEqual(settings([ME, PA])));
  });

  it('REQ-CH-009 移出须确认相关创作实例将立即停止', async () => {
    const calls = mockApi({ 'GET /api/admin/tenant/personal-instances': { body: settings([ME, PA]) }, 'GET /api/admin/members': { body: members }, 'PUT /api/admin/tenant/personal-instances': (b) => ({ body: b }) });
    renderWith(<PlatformReviewTrialList />);
    await screen.findByTestId('platform-review-trial-list');
    const buttons = await screen.findAllByTestId('review-trial-revoke');
    await userEvent.click(buttons[1]!);
    expect(await screen.findByText(REVOKE_CONFIRM)).toBeTruthy();
    expect(REVOKE_CONFIRM).toContain('该成员的相关创作实例将立即停止');
    await userEvent.click(await screen.findByTestId('review-trial-revoke-confirm'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/admin/tenant/personal-instances')?.body).toEqual(settings([ME])));
  });
});
