// Spec 018 AC10: session retention setting (tenant admins edit, auditors read).
import { screen, waitFor, within } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConsoleApp from '../../src/console/ConsoleApp.tsx';
import { RetentionPending, RetentionSetting } from '../../src/console/RetentionSetting.tsx';
import { TenantSettingsPage } from '../../src/console/TenantSettingsPage.tsx';
import { me, mockApi, renderWith } from '../helpers.tsx';
import { ARCHIVE, archive } from './archive-fixtures.ts';

const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '#');
});

const as = (tenantRoles: string[]) => ({ ...me, member: { ...me.member, tenantRoles, platformAdmin: false }, spaces: [] });
const GET = 'GET /api/admin/tenant/retention';
const PUT = 'PUT /api/admin/tenant/retention';
const retention = (sessionRetentionDays: number | null, pendingDays: number | null = null, purgeNotBefore: string | null = null) => ({ sessionRetentionDays, pendingDays, purgeNotBefore });
const puts = (calls: { key: string; body: unknown }[]) => calls.filter((c) => c.key === PUT).map((c) => c.body);

describe('REQ-SES-009 规格 018 AC10 会话保留期', () => {
  it('defaults to "不清理"; first enabling asks for confirmation (7-day cooling, legal prerequisite), then shows the pending value', async () => {
    let state = retention(null);
    const calls = mockApi({
      [GET]: () => ({ body: state }),
      [PUT]: (b) => ((state = retention(null, (b as { sessionRetentionDays: number }).sessionRetentionDays, '2026-11-22T00:00:00Z')), { body: state }),
    });
    renderWith(<TenantSettingsPage canEdit />);
    await waitFor(() => expect(screen.getByTestId('retention-current').textContent).toContain('不清理（永久保留）'));
    expect((screen.getByRole('radio', { name: '不清理（永久保留）' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId('retention-pending')).toBeNull();

    await userEvent.click(screen.getByRole('radio', { name: '按天数清理' }));
    await userEvent.type(screen.getByLabelText('保留天数'), '365');
    await userEvent.click(screen.getByRole('button', { name: '保存保留期' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('启用会话清理前须取得法务对保留期的书面确认');
    expect(dialog.textContent).toContain('7 天冷静期');
    expect(puts(calls)).toEqual([]);
    await userEvent.click(within(dialog).getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(puts(calls)).toEqual([{ sessionRetentionDays: 365 }]));
    const pending = (await screen.findByTestId('retention-pending')).textContent!;
    expect(pending).toContain('365 天');
    expect(pending).toContain('冷静期至');
  });

  it('cancelling the confirmation sends nothing; shortening asks, extending and switching off save directly', async () => {
    let state = retention(400);
    const calls = mockApi({
      [GET]: () => ({ body: state }),
      [PUT]: (b) => ((state = retention((b as { sessionRetentionDays: number | null }).sessionRetentionDays)), { body: state }),
    });
    renderWith(<RetentionSetting canEdit />);
    await waitFor(() => expect(screen.getByTestId('retention-current').textContent).toContain('保留 400 天'));
    const daysInput = screen.getByLabelText('保留天数');
    // Shortening: asks; cancel sends nothing.
    await userEvent.clear(daysInput);
    await userEvent.type(daysInput, '200');
    await userEvent.click(screen.getByRole('button', { name: '保存保留期' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }));
    expect(puts(calls)).toEqual([]);
    // Extending: no confirmation.
    await userEvent.clear(daysInput);
    await userEvent.type(daysInput, '500');
    await userEvent.click(screen.getByRole('button', { name: '保存保留期' }));
    await waitFor(() => expect(puts(calls)).toEqual([{ sessionRetentionDays: 500 }]));
    await waitFor(() => expect(screen.getByTestId('retention-current').textContent).toContain('保留 500 天'));
    // Back to "never": no confirmation, null sent.
    await userEvent.click(screen.getByRole('radio', { name: '不清理（永久保留）' }));
    await userEvent.click(screen.getByRole('button', { name: '保存保留期' }));
    await waitFor(() => expect(puts(calls)).toEqual([{ sessionRetentionDays: 500 }, { sessionRetentionDays: null }]));
  });

  it('2026-11-29: reverting a pending shortening to the original value clears the notice; the paused purges are one quiet line', async () => {
    const future = new Date(Date.now() + 5 * 86_400_000).toISOString();
    let state = retention(null);
    mockApi({
      [GET]: () => ({ body: state }),
      // The database function (AC10): shortening is pending with a 7-day cooling period; back to "never" applies at once,
      // clears the pending value and leaves the cooling period unchanged.
      [PUT]: (b) => {
        const days = (b as { sessionRetentionDays: number | null }).sessionRetentionDays;
        state = days === null ? retention(null, null, future) : retention(null, days, future);
        return { body: state };
      },
    });
    renderWith(<RetentionSetting canEdit />);
    await waitFor(() => expect(screen.getByTestId('retention-current').textContent).toContain('不清理（永久保留）'));
    await userEvent.click(screen.getByRole('radio', { name: '按天数清理' }));
    await userEvent.type(screen.getByLabelText('保留天数'), '200');
    await userEvent.click(screen.getByRole('button', { name: '保存保留期' }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '确认保存' }));
    expect((await screen.findByTestId('retention-pending')).textContent).toContain('200 天');
    // Revert within the cooling period.
    await userEvent.click(screen.getByRole('radio', { name: '不清理（永久保留）' }));
    await userEvent.click(screen.getByRole('button', { name: '保存保留期' }));
    await waitFor(() => expect(screen.queryByTestId('retention-pending')).toBeNull());
    expect(screen.getByTestId('retention-cooling-only').textContent).toContain('待生效的缩短已撤销');
  });

  it('nothing is shown once nothing is pending and the cooling period has passed', () => {
    const r = renderWith(<RetentionPending pendingDays={null} purgeNotBefore="2026-11-22T00:00:00Z" now={Date.parse('2026-11-29T00:00:00Z')} />);
    expect(r.container.textContent).toBe('');
  });

  it('is read-only for auditors: current and pending values are shown, nothing can be saved', async () => {
    mockApi({ [GET]: { body: retention(400, 200, '2026-11-22T00:00:00Z') } });
    renderWith(<RetentionSetting canEdit={false} />);
    await waitFor(() => expect(screen.getByTestId('retention-current').textContent).toContain('保留 400 天'));
    expect(screen.getByTestId('retention-pending').textContent).toContain('200 天');
    expect(screen.getByTestId('retention-readonly')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存保留期' })).toBeNull();
    expect(screen.queryByLabelText('保留天数')).toBeNull();
  });

  it('in the console: tenant admins edit under 租户设置; auditors read it in the audit archive area', async () => {
    mockApi({
      [GET]: { body: retention(null) },
      [ARCHIVE]: { body: archive() },
      'GET /api/admin/members': { body: [] },
      'GET /api/admin/audit?limit=50': { body: [] },
      'GET /api/break-glass?review=pending&limit=200': { body: [] },
    });
    history.replaceState(null, '', '#/console/tenant');
    const admin = renderWith(<ConsoleApp me={as(['tenant_admin']) as never} />);
    expect(await screen.findByRole('button', { name: '保存保留期' })).toBeTruthy();
    admin.unmount();
    history.replaceState(null, '', '#/console/audit');
    renderWith(<ConsoleApp me={as(['auditor']) as never} />);
    await userEvent.click(await screen.findByRole('tab', { name: '归档' }));
    await waitFor(() => expect(screen.getByTestId('retention-current').textContent).toContain('不清理（永久保留）'));
    expect(screen.getByTestId('retention-readonly')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '保存保留期' })).toBeNull();
  });
});
