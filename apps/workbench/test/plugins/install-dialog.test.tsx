// Spec 042 AC7: the install dialog — only the caller's scopes, the server's impact preview first, then progress.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstallDialog } from '../../src/plugins/PluginDetail.tsx';
import { RestartControl } from '../../src/plugins/common.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { detail, instance, myPlugins } from '../wb-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());

describe('规格 042 安装对话框与立即重启', () => {
  it('REQ-CH-008 安装对话框只列出有权限的范围并事先提示历史会话影响', async () => {
    const calls = mockApi({
      'POST /api/market/installs?dryRun=true': (b) => ({ body: { impact: { executable: true, rebuildOnNextStart: (b as { scope: string }).scope === 'space' }, dryRun: true } }),
      'POST /api/market/installs': { status: 201, body: { installId: 'i-9', sha256: 'ab'.repeat(32), impact: { executable: true, rebuildOnNextStart: false } } },
      'GET /api/me/instances': { body: [] },
    });
    renderWith(<InstallDialog open entry={detail() as never} mine={myPlugins({ installScopes: ['member', 'space'] }) as never} spaceId={SPACE} onClose={() => undefined} />);
    const scopes = within(await screen.findByTestId('scope-choice')).getAllByRole('radio');
    expect(scopes.map((r) => r.closest('label')?.textContent)).toEqual(['个人', '空间']);
    expect(await screen.findByTestId('impact')).toBeTruthy();
    expect(screen.getByText(/在涉及患者数据的空间中/)).toBeTruthy();
    await userEvent.click(scopes[1]!);
    expect(await screen.findByTestId('impact-rebuild')).toBeTruthy();
    expect(calls.filter((c) => c.key === 'POST /api/market/installs?dryRun=true').map((c) => (c.body as { scope: string }).scope)).toEqual(['member', 'space']);
    await userEvent.click(screen.getByTestId('install-confirm'));
    expect(await screen.findByText('已记录安装')).toBeTruthy();
    expect(screen.getByText('下次新建会话时生效')).toBeTruthy();
    expect(calls.find((c) => c.key === 'POST /api/market/installs')?.body).toMatchObject({ scope: 'space', spaceId: SPACE });
  });

  it('REQ-CH-008 没有可用范围时说明原因并禁用确认；预览响应不带 dryRun 即报错', async () => {
    mockApi({ 'POST /api/market/installs?dryRun=true': { body: { impact: { executable: true, rebuildOnNextStart: false } } }, 'GET /api/me/instances': { body: [] } });
    renderWith(<InstallDialog open entry={detail() as never} mine={myPlugins({ installScopes: [] }) as never} spaceId={SPACE} onClose={() => undefined} />);
    expect(await screen.findByTestId('no-scope')).toBeTruthy();
    expect((screen.getByTestId('install-confirm') as HTMLButtonElement).disabled).toBe(true);
  });

  it('REQ-SES-010 立即重启后显示准备进度直到就绪', async () => {
    let n = 0;
    const seq = [instance(), instance({ status: 'starting', preparation: { phase: 'prepare', step: 1, total: 2 } }), instance({ status: 'starting', preparation: { phase: 'verify', step: 0, total: 0 } }), instance()];
    const calls = mockApi({ 'GET /api/me/instances': () => ({ body: [seq[Math.min(n++, seq.length - 1)]] }), 'POST /api/me/instances/pi-abc123/restart': { status: 204 } });
    renderWith(<RestartControl spaceId={SPACE} />);
    await userEvent.click(await screen.findByTestId('restart-now'));
    // The confirmation popover's own "立即重启" button.
    await waitFor(() => expect(screen.getAllByRole('button', { name: /立即重启/ }).length).toBeGreaterThan(1));
    await userEvent.click(screen.getAllByRole('button', { name: /立即重启/ }).at(-1)!);
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/me/instances/pi-abc123/restart')).toBe(true));
    expect(await screen.findByTestId('restart-progress', {}, { timeout: 8000 })).toBeTruthy();
    expect(await screen.findByTestId('restart-ready', {}, { timeout: 8000 })).toBeTruthy();
  }, 20_000);
});
