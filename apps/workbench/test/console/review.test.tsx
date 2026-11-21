// Spec 045 T007 (AC4–AC8): review queue, review page, file viewer, decision buttons, trial, withdraw, upload, promotion.
// Tests are split by name across this file and the dedicated files listed in the design; synthetic fixtures only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReviewPage, decisionBlock } from '../../src/console/market/ReviewPage.tsx';
import { groupQueue, reviewerLabel } from '../../src/console/market/ReviewQueue.tsx';
import { me, mockApi, renderWith } from '../helpers.tsx';
import { ME, OTHER, PA, SHA, VID, content, meta } from './market-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const asMe = { ...me, member: { ...me.member, id: ME, tenantRoles: ['tenant_admin'], platformAdmin: false } };
const access = { tenantAdmin: true, platform: false };

describe('AC4 审核队列', () => {
  it('REQ-CH-009 审核队列按待我审核、全部与我的提交分组', () => {
    const list = [meta(), meta({ versionId: 'v2', reviewerId: OTHER, submittedBy: ME }), meta({ versionId: 'v3', state: 'published' }), meta({ versionId: 'v4', fallbackReview: true, reviewerId: null, submittedBy: ME })] as never[];
    const g = groupQueue(list, ME);
    expect(g.mine.map((v: { versionId: string }) => v.versionId)).toEqual([VID]);
    expect(g.all).toHaveLength(4);
    expect(g.submitted.map((v: { versionId: string }) => v.versionId)).toEqual(['v2', 'v4']);
    const names = new Map([[OTHER, '王管理员']]);
    expect(reviewerLabel({ reviewerId: null, fallbackReview: true }, ME, names)).toBe('平台审核（兜底）');
    expect(reviewerLabel({ reviewerId: PA, fallbackReview: true }, ME, names)).toBe('平台审核（兜底）');
    expect(reviewerLabel({ reviewerId: ME, fallbackReview: false }, ME, names)).toBe('本人');
    expect(reviewerLabel({ reviewerId: OTHER, fallbackReview: false }, ME, names)).toBe('王管理员');
  });
});

describe('AC5 审核页内容', () => {
  it('REQ-PLG-004 审核页显示入库检查、敏感扫描规则与位置、提示、漏洞、构建脚本与文件清单', async () => {
    mockApi({ [`GET /api/admin/market/versions/${VID}`]: { body: { meta: meta(), content: content() } }, 'GET /api/admin/members': { body: [] } });
    renderWith(<ReviewPage source="tenant" versionId={VID} me={asMe as never} access={access} />);
    expect(await screen.findByTestId('review-page')).toBeTruthy();
    expect(screen.getByTestId('review-header').textContent).toContain(SHA.slice(0, 12));
    const sens = screen.getByTestId('sensitive-findings');
    const pkgs = within(sens).getAllByTestId('sensitive-package').map((p) => p.textContent ?? '');
    expect(pkgs.some((t) => t.includes('@guling-e2e/console-dep@1.0.0') && t.includes('已由平台豁免') && t.includes('cn-mobile') && t.includes('data/sample.txt'))).toBe(true);
    expect(pkgs.some((t) => t.includes('@guling-e2e/console-demo@1.0.0') && t.includes('根包命中不可豁免'))).toBe(true);
    expect(screen.getByTestId('intake-hints').textContent).toContain('网络地址或主机名');
    expect(screen.getByTestId('intake-vulns').textContent).toContain('CVE-2099-0001');
    expect(screen.getByTestId('intake-builds').textContent).toContain('待平台批准');
    expect(screen.getByTestId('file-list')).toBeTruthy();
    expect(screen.getByText('一致性数据，不是审核依据')).toBeTruthy();
  });

  it('REQ-PLG-004 维护者看未发布版本只有元数据', async () => {
    mockApi({ [`GET /api/admin/market/versions/${VID}`]: { body: { meta: meta({ reviewerId: OTHER, submittedBy: PA }), content: null } }, 'GET /api/admin/members': { body: [] } });
    renderWith(<ReviewPage source="tenant" versionId={VID} me={asMe as never} access={access} />);
    expect(await screen.findByTestId('content-hidden')).toBeTruthy();
    expect(screen.queryByTestId('file-list')).toBeNull();
  });
});

describe('AC6 试用、批准与退回', () => {
  it('REQ-PLG-004 提交者的审核按钮不可用且接口拒绝提交者的决定', async () => {
    expect(decisionBlock({ submittedBy: ME, reviewerId: ME, state: 'pending-review' }, ME)).toBe('你是提交者，不能审核自己的版本');
    expect(decisionBlock({ submittedBy: OTHER, reviewerId: OTHER, state: 'pending-review' }, ME)).toBe('你不是该版本的审核人');
    expect(decisionBlock({ submittedBy: OTHER, reviewerId: ME, state: 'pending-review' }, ME)).toBeUndefined();
    mockApi({ [`GET /api/admin/market/versions/${VID}`]: { body: { meta: meta({ submittedBy: ME, reviewerId: OTHER }), content: content() } }, 'GET /api/admin/members': { body: [] } });
    renderWith(<ReviewPage source="tenant" versionId={VID} me={asMe as never} access={access} />);
    await screen.findByTestId('review-page');
    for (const id of ['approve', 'return', 'trial']) expect((screen.getByTestId(id) as HTMLButtonElement).disabled, id).toBe(true);
    expect(screen.getByTestId('decision-block').textContent).toBe('你是提交者，不能审核自己的版本');
  });

  it('REQ-PLG-004 批准携带页面加载时的归档杂凑', async () => {
    const calls = mockApi({
      [`GET /api/admin/market/versions/${VID}`]: { body: { meta: meta(), content: content() } }, 'GET /api/admin/members': { body: [] },
      [`POST /api/admin/market/versions/${VID}/decision`]: { status: 204 },
    });
    renderWith(<ReviewPage source="tenant" versionId={VID} me={asMe as never} access={access} />);
    await userEvent.click(await screen.findByTestId('approve'));
    await userEvent.click(await screen.findByTestId('approve-confirm'));
    await waitFor(() => expect(calls.find((c) => c.key === `POST /api/admin/market/versions/${VID}/decision`)?.body).toEqual({ decision: 'approve', archiveSha256: SHA }));
  });

  it('REQ-PLG-005 审核人从控制台把待审版本加入创作实例试用', async () => {
    const calls = mockApi({
      [`GET /api/admin/market/versions/${VID}`]: { body: { meta: meta(), content: content() } }, 'GET /api/admin/members': { body: [] },
      'POST /api/authoring/review-trials': { status: 201, body: {} },
    });
    renderWith(<ReviewPage source="tenant" versionId={VID} me={asMe as never} access={access} />);
    await userEvent.click(await screen.findByTestId('trial'));
    await userEvent.click(within(await screen.findByTestId('trial-space')).getByRole('combobox'));
    await userEvent.click(await screen.findByText('心内科'));
    await userEvent.click(screen.getByTestId('trial-confirm'));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /api/authoring/review-trials')?.body).toEqual({ spaceId: me.spaces[0]!.id, versionId: VID }));
    expect((await screen.findAllByText('已加入试用集，在工作台新建创作会话即可试用')).length).toBeGreaterThan(0);
  });

  it('REQ-CH-009 平台版本与兜底审核不显示试用按钮', async () => {
    for (const source of ['platform', 'fallback'] as const) {
      const url = source === 'platform' ? '/api/platform/market/versions' : '/api/platform/market/tenant-reviews';
      mockApi({ [`GET ${url}/${VID}`]: { body: { meta: meta({ source: source === 'platform' ? 'platform' : 'tenant', fallbackReview: source === 'fallback' }), content: content() } } });
      const r = renderWith(<ReviewPage source={source} versionId={VID} me={{ ...asMe, member: { ...asMe.member, platformAdmin: true } } as never} access={{ tenantAdmin: false, platform: true }} />);
      await screen.findByTestId('review-page');
      expect(screen.queryByTestId('trial')).toBeNull();
      expect(screen.getByTestId('no-trial').textContent).toBe('平台版本暂不支持在创作实例中试用，请依据审核页内容审核');
      r.unmount();
      vi.unstubAllGlobals();
    }
  });
});
