// Spec 042 AC3: the "已安装" tab groups by scope and renders every state from `me/plugins` itself.
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginsPage } from '../../src/plugins/PluginsPage.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { ENTRY, ENTRY2, instance, myPlugins, plugin } from '../wb-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const page = () => renderWith(<PluginsPage spaceId={SPACE} tab="installed" onTab={() => undefined} onOpen={() => undefined} />);

const status = (group: HTMLElement, title: string) => within(within(group).getByText(title).closest('[data-testid="plugin-card"]') as HTMLElement).getByTestId('plugin-status').textContent;

describe('规格 042 插件页：已安装', () => {
  it('REQ-CH-008 已安装按个人、空间、租户分组并显示五种状态', async () => {
    mockApi({
      [`GET /api/me/plugins?spaceId=${SPACE}`]: {
        body: myPlugins({
          plugins: [
            plugin({ title: '已生效插件' }),
            plugin({ installId: 'i-2', title: '待重启插件', scope: 'space', status: 'pending-restart', packageName: '@demo/b', latestVersion: '2.0.0', latestVersionId: 'v2' }),
            plugin({ installId: 'i-3', title: '已撤回插件', scope: 'tenant', withdrawn: true, packageName: '@demo/c' }),
          ],
          overridden: [{ installId: 'i-4', scope: 'tenant', packageName: '@demo/d', reason: 'incompatible', title: '不兼容插件', version: '1.0.0', entryId: ENTRY2, source: 'tenant', canManage: false }],
          disabledPlugins: [{ installId: 'i-5', scope: 'space', entryId: ENTRY, source: 'tenant', versionId: 'v', version: '1.0.0', packageName: '@demo/e', title: '停用插件', description: '', canManage: true, disabledBy: 'member', disableId: 'd-1' }],
        }),
      },
      'GET /api/me/instances': { body: [instance()] },
    });
    page();
    const groups = { member: await screen.findByTestId('installed-group-member'), space: screen.getByTestId('installed-group-space'), tenant: screen.getByTestId('installed-group-tenant') };
    expect(status(groups.member, '已生效插件')).toBe('已生效');
    expect(status(groups.space, '待重启插件')).toBe('重启后生效');
    expect(within(groups.space).getByText('有新版本')).toBeTruthy();
    expect(status(groups.space, '停用插件')).toBe('已停用（仅对我）');
    expect(status(groups.tenant, '已撤回插件')).toBe('已撤回');
    expect(status(groups.tenant, '不兼容插件')).toBe('不兼容');
    // A pending restart: the banner with "立即重启".
    expect(screen.getByTestId('restart-banner').textContent).toContain('有插件变更将在重启实例后生效');
  });

  it('REQ-CH-008 没有会话入口时让 Agent 创建插件为禁用并有提示（规格 043 起由工作台传入入口）', async () => {
    mockApi({ [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins({ plugins: [] }) }, 'GET /api/me/instances': { body: [] } });
    const onTab = vi.fn();
    renderWith(<PluginsPage spaceId={SPACE} tab="installed" onTab={onTab} onOpen={() => undefined} />);
    await userEvent.click(await screen.findByTestId('add-plugin'));
    const agent = await screen.findByTestId('add-by-agent');
    expect(agent.closest('li')?.getAttribute('aria-disabled')).toBe('true');
    await userEvent.hover(agent);
    expect(await screen.findByText('在对话中让 Agent 创建插件（创作会话只对你可见）')).toBeTruthy();
    await userEvent.click(screen.getByText('从市场安装'));
    expect(onTab).toHaveBeenCalledWith('discover');
  });
});
