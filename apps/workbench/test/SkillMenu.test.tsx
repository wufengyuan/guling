// Spec 042 AC10: typing "/" lists the session's skills; choosing one inserts `/name `.
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation, filterSkills } from '../src/components/Conversation.tsx';
import { mockApi, renderWith, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const SID = '55555555-5555-4555-8555-555555555555';

describe('规格 042 skill 菜单', () => {
  it('REQ-CH-008 键入斜杠列出可用 skill 并插入调用', async () => {
    mockApi({ [`GET /api/sessions/${SID}/skills`]: { body: { skills: [{ name: 'wb-notes', description: '示例说明', source: 'plugin', plugin: '@demo/wb' }, { name: 'ws-skill', description: '工作区', source: 'workspace' }, { name: 'mine', description: 'notes 个人', source: 'personal' }], partial: true } } });
    renderWith(<Conversation session={session({ instanceClass: 'personal' }) as never} events={[]} selectedTool={undefined} onSelectTool={() => undefined} />);
    const input = screen.getByPlaceholderText(/描述您的问题/);
    await userEvent.type(input, '/');
    await waitFor(() => expect(screen.getAllByTestId('skill-option').length).toBe(3));
    expect(screen.getByText('工作区 skill 暂未取到')).toBeTruthy();
    await userEvent.type(input, 'ws');
    expect(screen.getAllByTestId('skill-option').map((o) => o.textContent?.split(' ')[0])).toEqual(['/ws-skill']);
    await userEvent.keyboard('{Enter}');
    expect((input as HTMLTextAreaElement).value).toBe('/ws-skill ');
    expect(screen.queryByTestId('skill-menu')).toBeNull();
    // Name prefix first, then a description match.
    expect(filterSkills([{ name: 'b-notes', description: '', source: 'workspace' }, { name: 'x', description: 'notes', source: 'personal' }, { name: 'notes', description: '', source: 'plugin' }] as never, 'notes').map((s) => s.name)).toEqual(['notes', 'b-notes', 'x']);
  });

  it('REQ-CH-008 非个人实例会话的菜单为空', async () => {
    mockApi({});
    renderWith(<Conversation session={session() as never} events={[]} selectedTool={undefined} onSelectTool={() => undefined} />);
    await userEvent.type(screen.getByPlaceholderText(/描述您的问题/), '/');
    expect(screen.getByTestId('skill-menu').textContent).toContain('本会话没有可用的 skill');
  });
});
