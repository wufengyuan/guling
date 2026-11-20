// Spec 043 AC6 / AC13: the "试用" card of a plugin-manager install request.
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TrialCard } from '../../src/authoring/TrialCard.tsx';
import { mockApi, renderWith } from '../helpers.tsx';
import { draft, SESSION } from './fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const step = (over: Record<string, unknown> = {}) => ({ kind: 'trial' as const, requestId: 'req-1', path: 'plugins/authored-echo', expiresAt: new Date(Date.now() + 600_000).toISOString(), at: '2026-11-19T00:00:00Z', ...over });

describe('规格 043 工作台：试用卡片', () => {
  it('REQ-CH-008 试用卡片标由实例报告并调用试用接口', async () => {
    const calls = mockApi({ [`POST /api/authoring/sessions/${SESSION}/trials`]: { status: 202, body: draft({ state: 'packing' }) } });
    renderWith(<TrialCard sessionId={SESSION} step={step()} />);
    expect(screen.getByTestId('trial-card').textContent).toContain('plugins/authored-echo');
    expect(screen.getByTestId('reported').textContent).toBe('由实例报告');
    await userEvent.click(screen.getByTestId('trial-accept'));
    await vi.waitFor(() => expect(calls.find((c) => c.key === `POST /api/authoring/sessions/${SESSION}/trials`)?.body).toEqual({ path: 'plugins/authored-echo', requestId: 'req-1' }));
    expect(await screen.findByTestId('trial-started')).toBeTruthy();
  });

  it('REQ-CH-008 忽略试用请求不调用接口；过期的请求不能试用', async () => {
    const calls = mockApi({});
    renderWith(<TrialCard sessionId={SESSION} step={step()} />);
    await userEvent.click(screen.getByTestId('trial-ignore'));
    expect(screen.getByTestId('trial-card').textContent).toContain('已忽略');
    expect(calls).toHaveLength(0);
    renderWith(<TrialCard sessionId={SESSION} step={step({ requestId: 'req-2', expiresAt: '2020-01-01T00:00:00Z' })} />);
    expect(screen.getAllByTestId('trial-accept').at(-1)?.hasAttribute('disabled')).toBe(true);
  });
});
