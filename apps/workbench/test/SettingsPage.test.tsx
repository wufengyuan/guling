// Spec 042 AC13: the settings page lists the member's personal instances and restarts them; switches are read-only.
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsPage } from '../src/settings/SettingsPage.tsx';
import { mockApi, renderWith, SPACE } from './helpers.tsx';
import { instance, myPlugins } from './wb-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());

describe('规格 042 设置页', () => {
  it('REQ-SES-010 设置页列出本人个人实例并可立即重启', async () => {
    const calls = mockApi({
      'GET /api/me/instances': { body: [instance({ capabilityPolicy: 'personal-no-local-tools' }), instance({ id: 'pi-other1', spaceId: 'other' })] },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins({ installScopes: ['member'] }) },
      'POST /api/me/instances/pi-abc123/restart': { status: 204 },
    });
    renderWith(<SettingsPage spaceId={SPACE} />);
    expect((await screen.findAllByTestId('instance-item')).length).toBe(1);
    const switches = screen.getByTestId('space-switches').textContent ?? '';
    expect(switches).toContain('本地工具关闭');
    expect(switches).toContain('允许成员个人安装开启');
    await userEvent.click(screen.getByTestId('restart-now'));
    await waitFor(() => expect(screen.getAllByRole('button', { name: /立即重启/ }).length).toBeGreaterThan(1));
    await userEvent.click(screen.getAllByRole('button', { name: /立即重启/ }).at(-1)!);
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/me/instances/pi-abc123/restart')).toBe(true));
    // The console's space configuration is never read from the workbench.
    expect(calls.some((c) => c.key.includes('/config'))).toBe(false);
  });
});
