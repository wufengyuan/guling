// Spec 017 in the console: space config keys, the grants page and the break-glass report.
import { screen, waitFor, within } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConsoleApp from '../../src/console/ConsoleApp.tsx';
import { BreakGlassPage } from '../../src/console/BreakGlassPage.tsx';
import { GrantsPage } from '../../src/console/GrantsPage.tsx';
import { SpaceConfigForm } from '../../src/console/SpacesPage.tsx';
import { SPACE, grant, me, mockApi, renderWith, report } from '../helpers.tsx';

// antd keeps `pointer-events: none` while a modal or dropdown animates; on a loaded machine that outlasts the click.
const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

/** Click and paste: typing long Chinese text key by key is slow and adds nothing here. */
const fill = async (el: HTMLElement, text: string) => {
  await userEvent.click(el);
  await userEvent.paste(text);
};

afterEach(() => vi.unstubAllGlobals());
const config = { presets: [], modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical' };
const LIST = 'GET /api/break-glass?review=pending&limit=200';
const ALL = 'GET /api/break-glass?review=all&limit=200';

describe('REQ-TEN-006 REQ-TEN-007 规格 017 AC7 / AC11 空间配置', () => {
  it('saves breakGlassMaxMinutes and grantRequestsAllowed; 409 no-auditor shows the server message', async () => {
    const calls = mockApi({
      [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 3, kernelVersion: null, config } },
      'GET /api/admin/models': { body: [] },
      [`PUT /api/admin/spaces/${SPACE}/config`]: { status: 409, body: { code: 'no-auditor', message: '租户内没有状态正常的审计员，不能开启紧急访问' } },
    });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite />);
    const cap = await screen.findByLabelText(/紧急访问时长上限/);
    expect((cap as HTMLInputElement).value).toBe('0'); // missing key = 0 (not allowed)
    const toggle = screen.getByRole('switch', { name: '允许其他空间成员申请临时授权' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await userEvent.clear(cap);
    await userEvent.type(cap, '60');
    await userEvent.click(toggle);
    await userEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(calls.some((c) => c.key === `PUT /api/admin/spaces/${SPACE}/config`)).toBe(true));
    const put = calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/config`)!.body as { config: Record<string, unknown> };
    expect(put.config).toMatchObject({ breakGlassMaxMinutes: 60, grantRequestsAllowed: true });
    expect(Object.keys(put.config).toSorted()).toEqual(['allowMemberPluginInstalls', 'breakGlassMaxMinutes', 'defaultPurpose', 'defaultScope', 'grantRequestsAllowed', 'localTools', 'modelRoute', 'toolAllowlist']);
    expect((await screen.findByTestId('config-refused')).textContent).toContain('租户内没有状态正常的审计员，不能开启紧急访问');
    expect(screen.queryByText('配置已被他人修改，请刷新后重试')).toBeNull(); // not mistaken for a stale revision
  });
});

describe('REQ-TEN-006 规格 017 AC8 / AC10 访问授权页', () => {
  it('lists managed grants; approved ones can be revoked; reasons the server withholds show as —', async () => {
    const A = '15151515-1515-4515-8515-151515151515';
    const calls = mockApi({
      'GET /api/space-grants?view=managed': {
        body: [
          grant({ id: A, status: 'approved', roles: ['consultant'], reason: null, startsAt: '2026-11-15T01:00:00Z', expiresAt: '2026-11-15T05:00:00Z' }),
          grant({ id: 'e', status: 'ended', endReason: 'expired', reason: null }),
        ],
      },
      [`POST /api/space-grants/${A}/revoke`]: { status: 503, body: { code: 'unavailable', message: '审计暂不可用，操作未生效，请稍后再试' } },
    });
    renderWith(<GrantsPage />);
    await screen.findByText('consultant');
    const rows = screen.getAllByRole('row');
    const body = rows.slice(1);
    expect(body[0]!.textContent).toContain('consultant');
    expect(body[1]!.textContent).toContain('已到期');
    expect(within(body[1]!).queryByRole('button', { name: '收回' })).toBeNull();
    expect(screen.queryByText('会诊需要查看心内科的检验结果')).toBeNull();
    await userEvent.click(within(body[0]!).getByRole('button', { name: '收回' }));
    await userEvent.click(await screen.findByRole('button', { name: /确\s*定|OK/ }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/space-grants/${A}/revoke`)).toBe(true));
    expect(await screen.findByText('审计暂不可用，操作未生效，请稍后再试')).toBeTruthy();
  });

  it('owners see the reason and can filter by status', async () => {
    const calls = mockApi({ 'GET /api/space-grants?view=managed': { body: [grant()] }, 'GET /api/space-grants?view=managed&status=approved': { body: [] } });
    renderWith(<GrantsPage />);
    expect(await screen.findByText('会诊需要查看心内科的检验结果')).toBeTruthy();
    await userEvent.click(screen.getByRole('combobox', { name: '状态' }));
    await userEvent.click(await screen.findByTitle('已批准'));
    await waitFor(() => expect(calls.some((c) => c.key === 'GET /api/space-grants?view=managed&status=approved')).toBe(true));
  });
});

describe('REQ-TEN-007 规格 017 AC16 紧急访问报表', () => {
  const rows = [
    report(),
    report({ id: 'r2', active: true, overdue: false, endedAt: null, endReason: null, capSetBySelf: true, recentCount: 3, limitHits: 1 }),
    report({ id: 'r3', memberId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', memberDisplayName: '周医生', memberLogin: 'zhou', overdue: false, reviewStatus: 'appropriate', reviewNote: '抢救记录完整', reviewerRecentAuditor: true, reviewerAuditorSince: '2026-11-12T00:00:00Z' }),
  ];

  it('groups by member, marks unreviewed rows red and active rows orange, and shows the flags', async () => {
    mockApi({ [LIST]: { body: rows } });
    renderWith(<BreakGlassPage canReview />);
    const groups = await screen.findAllByTestId('break-glass-member');
    expect(groups.map((g) => g.querySelector('.gl-serif')!.textContent)).toEqual([expect.stringContaining('赵医生'), expect.stringContaining('周医生')]);
    expect(screen.getByTestId('pending-count').textContent).toBe('1 条待审查');
    const zhao = within(groups[0]!).getAllByRole('row').slice(1);
    expect(zhao[0]!.className).toContain('gl-row-overdue');
    expect(zhao[0]!.textContent).toContain('已结束 · 待审查');
    expect(zhao[1]!.className).toContain('gl-row-active');
    expect(zhao[1]!.textContent).toContain('进行中');
    expect(within(zhao[1]!).getByTestId('flag-cap-self').textContent).toBe('上限由本人调整');
    expect(zhao[1]!.textContent).toContain('24 小时内 3 次');
    expect(zhao[1]!.textContent).toContain('超限 1 次');
    expect(zhao[0]!.textContent).toContain('急诊抢救，查看全病区检验'); // auditors see the reason
    const zhou = within(groups[1]!).getAllByRole('row').slice(1);
    expect(zhou[0]!.className).not.toContain('gl-row-overdue');
    expect(zhou[0]!.textContent).toContain('已审查 · 恰当');
    expect(zhou[0]!.textContent).toContain('审查人为新任审计员');
    // Only ended, unreviewed rows can be reviewed.
    expect(within(zhao[0]!).getByRole('button', { name: '审查' })).toBeTruthy();
    expect(within(zhao[1]!).queryByRole('button', { name: '审查' })).toBeNull();
    expect(within(zhou[0]!).queryByRole('button', { name: '审查' })).toBeNull();
  });

  it('reviews with the whole session audit, an outcome and a note in the body; errors show the server message', async () => {
    const id = rows[0]!.id;
    let n = 0;
    const calls = mockApi({
      [LIST]: { body: rows },
      [`GET /api/break-glass/${id}/audit`]: { body: [{ seq: 41, at: '2026-11-15T00:05:00Z', type: 'tool.called', actor: 'x', target: 'y', payload: '{"tool":"patient_list","scope":"space"}' }] },
      [`POST /api/break-glass/${id}/review`]: () => (++n === 1 ? { status: 400, body: { code: 'reason-has-identifier', message: '说明疑似包含身份证号、手机号或病历号，请删除后重试' } } : { body: report({ reviewStatus: 'inappropriate', overdue: false }) }),
    });
    renderWith(<BreakGlassPage canReview />);
    const groups = await screen.findAllByTestId('break-glass-member');
    await userEvent.click(within(groups[0]!).getByRole('button', { name: '审查' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('tool.called')).toBeTruthy();
    const submit = within(dialog).getByRole('button', { name: '提交审查' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(within(dialog).getByText('不恰当'));
    await fill(within(dialog).getByLabelText('审查说明'), '未见抢救记录');
    await userEvent.click(submit);
    expect((await within(dialog).findByTestId('review-error')).textContent).toContain('说明疑似包含');
    await userEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const posts = calls.filter((c) => c.key === `POST /api/break-glass/${id}/review`);
    expect(posts.at(-1)!.body).toEqual({ outcome: 'inappropriate', note: '未见抢救记录' });
    expect(calls.every((c) => !c.key.includes('抢救') && !c.key.includes(encodeURIComponent('抢救')))).toBe(true);
  });

  it('opens the session audit view; switching to 全部 lists everything', async () => {
    const calls = mockApi({ [LIST]: { body: [rows[0]] }, [ALL]: { body: rows }, [`GET /api/break-glass/${rows[0]!.id}/audit`]: { body: [] } });
    renderWith(<BreakGlassPage canReview />);
    await userEvent.click(await screen.findByRole('button', { name: '会话审计' }));
    expect(await screen.findByText('该会话没有工具调用审计')).toBeTruthy();
    await userEvent.click(screen.getByText('全部'));
    await waitFor(() => expect(calls.some((c) => c.key === ALL)).toBe(true));
    expect(await screen.findByText('周医生')).toBeTruthy();
  });

  it('space owners see metadata only: no reason column, no review', async () => {
    mockApi({ [LIST]: { body: [report({ reason: null })] } });
    renderWith(<BreakGlassPage canReview={false} />);
    const group = await screen.findByTestId('break-glass-member');
    expect(within(group).queryByText('理由')).toBeNull();
    expect(within(group).queryByRole('button', { name: '审查' })).toBeNull();
    expect(within(group).queryByRole('button', { name: '会话审计' })).toBeNull();
  });

  it('the menu shows the number of reviews pending for auditors', async () => {
    mockApi({ [LIST]: { body: rows }, 'GET /api/admin/audit?limit=50': { body: [] }, 'GET /api/admin/members': { body: [] } });
    renderWith(<ConsoleApp me={{ ...me, member: { ...me.member, tenantRoles: ['auditor'] }, spaces: [] } as never} />);
    await waitFor(() => expect(screen.getByTestId('break-glass-menu-count').textContent).toContain('1'));
  });
});
