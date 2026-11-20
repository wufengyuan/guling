// Spec 043 AC1 / AC13: the "让 Agent 创建插件" entry opens an authoring session; the session header shows "创作（仅你可见）".
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginsPage } from '../../src/plugins/PluginsPage.tsx';
import { AuthoringLabel } from '../../src/authoring/AuthoringLabel.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { myPlugins } from '../wb-fixtures.ts';
import { SESSION } from './fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const base = { [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins({ plugins: [] }) }, 'GET /api/me/instances': { body: [] } };

describe('规格 043 工作台：入口与创作会话', () => {
  it('REQ-CH-008 让 Agent 创建插件入口启用并打开标为创作（仅你可见）的会话', async () => {
    const calls = mockApi({ ...base, 'POST /api/authoring/sessions': { status: 201, body: { sessionId: SESSION, spaceId: SPACE, kind: 'authoring', label: '创作（仅你可见）', instanceClass: 'authoring', instanceId: 'pa-1' } } });
    const onAuthoring = vi.fn();
    renderWith(<PluginsPage spaceId={SPACE} tab="installed" onTab={() => undefined} onOpen={() => undefined} onAuthoring={onAuthoring} />);
    await userEvent.click(await screen.findByTestId('add-plugin'));
    const agent = await screen.findByTestId('add-by-agent');
    expect(agent.closest('li')?.getAttribute('aria-disabled')).not.toBe('true');
    await userEvent.click(agent);
    await vi.waitFor(() => expect(onAuthoring).toHaveBeenCalledWith(SESSION));
    expect(calls.find((c) => c.key === 'POST /api/authoring/sessions')?.body).toEqual({ spaceId: SPACE });
    // the session header label
    renderWith(<AuthoringLabel />);
    expect(screen.getByTestId('authoring-label').textContent).toBe('创作（仅你可见）');
  });

  it('REQ-PLG-005 空间关闭本地工具时入口禁用并说明原因', async () => {
    mockApi({ ...base, 'POST /api/authoring/sessions': { status: 409, body: { code: 'authoring-needs-local-tools', message: '本空间关闭了本地工具，无法在对话中创作插件', traceId: 't' } } });
    const onAuthoring = vi.fn();
    renderWith(<PluginsPage spaceId={SPACE} tab="installed" onTab={() => undefined} onOpen={() => undefined} onAuthoring={onAuthoring} />);
    await userEvent.click(await screen.findByTestId('add-plugin'));
    await userEvent.click(await screen.findByTestId('add-by-agent'));
    expect((await screen.findByTestId('authoring-unavailable')).textContent).toContain('本空间关闭了本地工具');
    expect(onAuthoring).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('add-plugin'));
    expect((await screen.findByTestId('add-by-agent')).closest('li')?.getAttribute('aria-disabled')).toBe('true');
  });
});
