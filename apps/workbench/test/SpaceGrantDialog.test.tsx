import { screen, waitFor, within } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpaceGrantDialog } from '../src/components/SpaceGrantDialog.tsx';
import { SPACE2, grant, mockApi, renderWith } from './helpers.tsx';

// antd keeps `pointer-events: none` while a modal or dropdown animates; on a loaded machine that outlasts the click.
const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

/** Click and paste: typing long Chinese text key by key is slow and adds nothing here. */
const fill = async (el: HTMLElement, text: string) => {
  await userEvent.click(el);
  await userEvent.paste(text);
};

afterEach(() => vi.unstubAllGlobals());
const REASON = '多学科会诊，需要查看神经内科的影像结果';

describe('REQ-TEN-006 规格 017 AC7 申请临时授权', () => {
  it('requests access to a grantable space with a reason and a preset duration (body only, never in the URL)', async () => {
    const calls = mockApi({
      'GET /api/space-grants/spaces': { body: [{ id: SPACE2, name: '神经内科' }] },
      'GET /api/space-grants?view=mine': { body: [] },
      'POST /api/space-grants': { status: 201, body: grant({ spaceId: SPACE2, spaceName: '神经内科' }) },
    });
    const onChanged = vi.fn();
    renderWith(<SpaceGrantDialog open onClose={() => undefined} onChanged={onChanged} />);
    expect(await screen.findByText('暂无申请')).toBeTruthy();
    expect(screen.getByText(/不要填写患者姓名、证件号/)).toBeTruthy();
    const submit = screen.getByRole('button', { name: '提交申请' });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('combobox', { name: '目标空间' }));
    await userEvent.click(await screen.findByTitle('神经内科'));
    await fill(screen.getByLabelText('理由'), REASON);
    for (const label of ['1 小时', '4 小时', '8 小时', '24 小时', '72 小时']) expect(screen.getByText(label)).toBeTruthy();
    await userEvent.click(screen.getByText('8 小时'));
    await userEvent.click(submit);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls.find((c) => c.key === 'POST /api/space-grants')!.body).toEqual({ spaceId: SPACE2, reason: REASON, durationMinutes: 480 });
    expect(calls.some((c) => c.key.includes(REASON.slice(0, 3)) || c.key.includes(encodeURIComponent(REASON.slice(0, 3))))).toBe(false);
  });

  it.each([
    [409, 'grant-exists', '您已有待处理或生效中的授权'],
    [400, 'reason-has-identifier', '理由疑似包含身份证号、手机号或病历号，请删除后重试'],
    [429, 'rate-limited', '申请过于频繁，请稍后再试'],
  ])('shows the server message on %i %s', async (status, code, text) => {
    mockApi({
      'GET /api/space-grants/spaces': { body: [{ id: SPACE2, name: '神经内科' }] },
      'GET /api/space-grants?view=mine': { body: [] },
      'POST /api/space-grants': { status, body: { code, message: text } },
    });
    renderWith(<SpaceGrantDialog open onClose={() => undefined} onChanged={() => undefined} />);
    await userEvent.click(screen.getByRole('combobox', { name: '目标空间' }));
    await userEvent.click(await screen.findByTitle('神经内科'));
    await fill(screen.getByLabelText('理由'), REASON);
    await userEvent.click(screen.getByRole('button', { name: '提交申请' }));
    expect((await screen.findByTestId('grant-error')).textContent).toContain(text);
  });
});

describe('REQ-TEN-006 规格 017 AC10 我的申请：撤回与放弃', () => {
  it('lists status and expiry; withdraws a pending request and relinquishes an approved grant', async () => {
    const pendingId = '13131313-1313-4313-8313-131313131313';
    const approvedId = '14141414-1414-4414-8414-141414141414';
    const until = new Date();
    until.setHours(23, 15, 0, 0);
    const calls = mockApi({
      'GET /api/space-grants/spaces': { body: [] },
      'GET /api/space-grants?view=mine': {
        body: [
          grant({ id: pendingId, spaceName: '神经内科' }),
          grant({ id: approvedId, spaceName: '心内科', status: 'approved', roles: ['consultant'], startsAt: new Date().toISOString(), expiresAt: until.toISOString() }),
          grant({ id: 'x', spaceName: '肾内科', status: 'ended', endReason: 'revoked', endedAt: new Date().toISOString() }),
        ],
      },
      [`POST /api/space-grants/${pendingId}/revoke`]: { status: 204 },
      [`POST /api/space-grants/${approvedId}/revoke`]: { status: 204 },
    });
    const onChanged = vi.fn();
    renderWith(<SpaceGrantDialog open onClose={() => undefined} onChanged={onChanged} />);
    const rows = await screen.findAllByTestId('my-grant');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('待审批'), expect.stringContaining('至 23:15 · consultant'), expect.stringContaining('已收回')]);
    expect(within(rows[2]!).queryByRole('button')).toBeNull();
    await userEvent.click(within(rows[0]!).getByRole('button', { name: '撤回' }));
    await userEvent.click(await screen.findByRole('button', { name: /确\s*定|OK/ }));
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/space-grants/${pendingId}/revoke`)).toBe(true));
    await userEvent.click(within(rows[1]!).getByRole('button', { name: '放弃授权' }));
    const confirms = await screen.findAllByRole('button', { name: /确\s*定|OK/ });
    await userEvent.click(confirms.at(-1)!);
    await waitFor(() => expect(calls.some((c) => c.key === `POST /api/space-grants/${approvedId}/revoke`)).toBe(true));
    expect(onChanged).toHaveBeenCalledTimes(2);
  });
});
