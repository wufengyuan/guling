// Spec 042 AC5 / AC6: plugin detail — introduction, origin, rows (member only), versions, content kinds and notes.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginDetail } from '../../src/plugins/PluginDetail.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { detail, ENTRY, myPlugins, plugin, version } from '../wb-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const view = () => renderWith(<PluginDetail source="tenant" entryId={ENTRY} spaceId={SPACE} onBack={() => undefined} />);

describe('规格 042 插件详情', () => {
  it('REQ-CH-008 详情页显示介绍、来源、行、版本、内容类别与兼容提示', async () => {
    const calls = mockApi({
      [`GET /api/market/entries/tenant/${ENTRY}`]: { body: detail({ versions: [version(), version({ versionId: 'v-old', version: '0.9.0', state: 'withdrawn' })] }) },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
      'GET /api/me/instances': { body: [] },
      'POST /api/market/disables?dryRun=true': { body: { impact: { executable: true, rebuildOnNextStart: true }, dryRun: true } },
      'POST /api/market/disables': { status: 201, body: { id: 'd-1', impact: { executable: true, rebuildOnNextStart: true } } },
    });
    view();
    expect((await screen.findByTestId('detail-readme')).querySelector('strong')?.textContent).toBe('加粗');
    const origin = screen.getByTestId('detail-origin');
    expect(origin.textContent).toContain('本单位市场');
    // Spec 042 2026-11-23 (P2): the root package and hash are folded under "高级".
    await userEvent.click(within(screen.getByTestId('detail-advanced')).getByText('高级'));
    expect(screen.getByTestId('detail-advanced').textContent).toContain('@demo/wb');
    expect(screen.getByTestId('detail-advanced').textContent).toContain('abababababab');
    expect(origin.textContent).toContain('本单位租户管理员');
    expect(screen.getByTestId('detail-kinds').textContent).toContain('Host 代码');
    expect(screen.getAllByTestId('row-item').map((r) => r.textContent?.trim())).toEqual(['fx-wb-tool', 'fx-wb-skills']);
    expect(screen.getByTestId('detail-versions').textContent).toContain('已撤回');
    // Disabling a row: the server's preview first (rebuild warning), then the real call with the row id.
    await userEvent.click(screen.getByTestId('row-switch-fx-wb-tool'));
    expect(await screen.findByTestId('impact-rebuild')).toBeTruthy();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /确\s*认/ }));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /api/market/disables')?.body).toEqual({ scope: 'member', spaceId: SPACE, packageName: '@demo/wb', rowId: 'fx-wb-tool' }));
  });

  it('REQ-PLG-001 带浏览器模块与斜杠命令的插件在详情页标明不支持', async () => {
    mockApi({
      [`GET /api/market/entries/tenant/${ENTRY}`]: { body: detail({ versions: [version({ contentKinds: ['browser-module', 'host-code'], hints: ['dsh-client', 'dsh-commands'], notes: ['插件界面在右侧"开始"页打开（沙箱中运行）', '斜杠命令不可用'] })] }) },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins({ plugins: [] }) },
      'GET /api/me/instances': { body: [] },
    });
    view();
    const notes = await screen.findByTestId('detail-notes');
    expect(notes.textContent).toContain('插件界面在右侧"开始"页打开（沙箱中运行）');
    expect(notes.textContent).toContain('斜杠命令不可用');
    expect(screen.getByTestId('detail-kinds').textContent).toContain('浏览器模块');
  });

  it('REQ-CH-008 卸载按钮只对能管理该安装的人显示', async () => {
    mockApi({
      [`GET /api/market/entries/tenant/${ENTRY}`]: { body: detail() },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins({ plugins: [plugin({ scope: 'space', canManage: false })] }) },
      'GET /api/me/instances': { body: [] },
    });
    view();
    expect((await screen.findByTestId('managed-by')).textContent).toBe('由空间负责人安装');
    expect(screen.queryByTestId('uninstall')).toBeNull();
    expect(screen.getByTestId('bundle-switch')).toBeTruthy();
  });
});
