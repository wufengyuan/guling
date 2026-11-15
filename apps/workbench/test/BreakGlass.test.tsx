import { render, screen, waitFor } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BreakGlassBanner, BreakGlassDialog, canOfferBreakGlass } from '../src/components/BreakGlass.tsx';
import { me, mockApi, session } from './helpers.tsx';

// antd keeps `pointer-events: none` while a modal or dropdown animates; on a loaded machine that outlasts the click.
const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

/** Click and paste: typing long Chinese text key by key is slow and adds nothing here. */
const fill = async (el: HTMLElement, text: string) => {
  await userEvent.click(el);
  await userEvent.paste(text);
};

afterEach(() => vi.unstubAllGlobals());
const S = '55555555-5555-4555-8555-555555555555';
const at = (iso: string) => Date.parse(iso);
const REASON = '急诊抢救，需要查看本病区全部患者的近期检验结果';
const space = (over: Record<string, unknown> = {}) => ({ ...me.spaces[0]!, breakGlassMaxMinutes: 30, ...over });

describe('REQ-TEN-007 规格 017 AC12 发起紧急访问', () => {
  it('offers the button only for an active clinical session in a space that allows it, by membership, with scope own', () => {
    const s = session();
    expect(canOfferBreakGlass(s as never, space() as never)).toBe(true);
    expect(canOfferBreakGlass(s as never, space({ breakGlassMaxMinutes: 0 }) as never)).toBe(false);
    expect(canOfferBreakGlass(s as never, space({ defaultScope: 'space' }) as never)).toBe(false);
    expect(canOfferBreakGlass(s as never, space({ grantExpiresAt: '2026-11-15T10:00:00Z' }) as never)).toBe(false);
    expect(canOfferBreakGlass(session({ purpose: 'research' }) as never, space() as never)).toBe(false);
    expect(canOfferBreakGlass(session({ status: 'closed' }) as never, space() as never)).toBe(false);
    expect(canOfferBreakGlass(s as never, undefined)).toBe(false);
  });

  it("shows the space's cap, needs a 10-character reason, and sends reason and minutes in the body only", async () => {
    const calls = mockApi({ [`POST /api/sessions/${S}/break-glass`]: { status: 201, body: { id: 'b1', sessionId: S, expiresAt: '2026-11-15T00:30:00Z' } } });
    const onStarted = vi.fn();
    render(<BreakGlassDialog open sessionId={S} maxMinutes={30} onCancel={() => undefined} onStarted={onStarted} />);
    expect(screen.getByText('本空间上限 30 分钟')).toBeTruthy();
    expect(screen.getByText(/不要填写患者姓名、证件号/)).toBeTruthy();
    const ok = screen.getByRole('button', { name: '确认发起' });
    await fill(screen.getByLabelText('理由'), '太短');
    expect((ok as HTMLButtonElement).disabled).toBe(true);
    await userEvent.clear(screen.getByLabelText('理由'));
    await fill(screen.getByLabelText('理由'), REASON);
    await userEvent.clear(screen.getByLabelText('时长（分钟）'));
    await userEvent.type(screen.getByLabelText('时长（分钟）'), '20');
    await userEvent.click(ok);
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(calls).toEqual([{ key: `POST /api/sessions/${S}/break-glass`, body: { reason: REASON, minutes: 20 } }]);
    expect(calls.every((c) => !c.key.includes(encodeURIComponent(REASON.slice(0, 4))) && !c.key.includes(REASON.slice(0, 4)))).toBe(true);
  });

  it.each([
    [429, 'break-glass-rate-limited', '24 小时内紧急访问次数已达上限（3 次）'],
    [409, 'break-glass-auditor', '审计员不能发起紧急访问'],
    [409, 'break-glass-active', '本会话已在紧急访问中'],
    [409, 'no-auditor', '租户内没有可审查的审计员，不能发起紧急访问'],
    [403, 'break-glass-grant-only', '仅靠临时授权进入的空间不能发起紧急访问'],
  ])('shows the server message on %i %s and does not start', async (status, code, text) => {
    mockApi({ [`POST /api/sessions/${S}/break-glass`]: { status, body: { code, message: text } } });
    const onStarted = vi.fn();
    render(<BreakGlassDialog open sessionId={S} maxMinutes={30} onCancel={() => undefined} onStarted={onStarted} />);
    await fill(screen.getByLabelText('理由'), REASON);
    await userEvent.click(screen.getByRole('button', { name: '确认发起' }));
    expect((await screen.findByTestId('break-glass-error')).textContent).toContain(text);
    expect(onStarted).not.toHaveBeenCalled();
  });
});

describe('REQ-TEN-007 规格 017 AC15 红色横幅', () => {
  it('counts down mm:ss, ends on demand, and disappears once expired', async () => {
    const onEnd = vi.fn();
    const expiresAt = '2026-11-15T00:30:00Z';
    const { rerender } = render(<BreakGlassBanner expiresAt={expiresAt} now={at('2026-11-15T00:17:55Z')} ending={false} onEnd={onEnd} />);
    expect(screen.getByRole('alert').textContent).toContain('紧急访问中');
    expect(screen.getByTestId('break-glass-countdown').textContent).toBe('剩余 12:05');
    await userEvent.click(screen.getByRole('button', { name: '结束紧急访问' }));
    expect(onEnd).toHaveBeenCalled();
    rerender(<BreakGlassBanner expiresAt={expiresAt} now={at('2026-11-15T00:29:59.200Z')} ending={false} onEnd={onEnd} />);
    expect(screen.getByTestId('break-glass-countdown').textContent).toBe('剩余 00:01');
    rerender(<BreakGlassBanner expiresAt={expiresAt} now={at('2026-11-15T00:30:00Z')} ending={false} onEnd={onEnd} />);
    expect(screen.queryByTestId('break-glass-banner')).toBeNull();
  });
});
