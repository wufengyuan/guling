// Spec 042 AC4: the "发现" tab — debounced search and the server's install state on each card.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginsPage } from '../../src/plugins/PluginsPage.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { myPlugins } from '../wb-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const entry = (id: string, title: string, installState: string) => ({ source: 'tenant', entryId: id, packageName: `@demo/${id.slice(0, 4)}`, title, description: '合成', authorLabel: null, categories: [], labels: [], updatedAt: '2026-11-19T00:00:00Z', latestVersion: '1.0.0', installState });

const card = async (title: string) => (await screen.findByText(title)).closest('[data-testid="market-card"]') as HTMLElement;
const button = async (title: string) => within(await card(title)).getByTestId('market-state') as HTMLButtonElement;

describe('规格 042 插件页：发现', () => {
  it('REQ-CH-008 发现页搜索防抖并按状态显示按钮', async () => {
    const list = { entries: [entry('a1111111-1111-4111-8111-111111111111', '可安装', 'install'), entry('a2222222-2222-4222-8222-222222222222', '已装', 'installed'), entry('a3333333-3333-4333-8333-333333333333', '可更新', 'update'), entry('a4444444-4444-4444-8444-444444444444', '不能装', 'incompatible')], nextCursor: null };
    const calls = mockApi({
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
      'GET /api/me/instances': { body: [] },
      [`GET /api/market/entries?spaceId=${SPACE}&sort=updated`]: { body: list },
      [`GET /api/market/entries?spaceId=${SPACE}&q=%E7%A4%BA%E4%BE%8B&sort=updated`]: { body: { entries: [], nextCursor: null } },
    });
    const onOpen = vi.fn();
    renderWith(<PluginsPage spaceId={SPACE} tab="discover" onTab={() => undefined} onOpen={onOpen} />);
    expect((await button('可安装')).textContent?.replace(/\s/g, '')).toBe('安装');
    expect((await button('已装')).disabled).toBe(true);
    expect((await button('可更新')).textContent?.replace(/\s/g, '')).toBe('有新版本');
    expect((await button('不能装')).disabled).toBe(true);
    await userEvent.click(await button('可安装'));
    expect(onOpen).toHaveBeenCalledWith('tenant', 'a1111111-1111-4111-8111-111111111111');
    // Typing fires one request after the 250 ms pause, not one per keystroke.
    await userEvent.type(screen.getByRole('searchbox', { name: '搜索插件' }), '示例');
    await waitFor(() => expect(calls.filter((c) => c.key.includes('q=')).length).toBe(1), { timeout: 2000 });
  });
});
