// Spec 042 2026-11-23 (product audit P0-3, P0-4, P1-3, P1-4, P1-5, P1-10): workbench fixes after the audit.
import { QueryClient } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { DraftsPanel } from '../src/authoring/DraftsPanel.tsx';
import { Conversation } from '../src/components/Conversation.tsx';
import { InstallDialog } from '../src/plugins/PluginDetail.tsx';
import { PluginsPage } from '../src/plugins/PluginsPage.tsx';
import { SettingsPage } from '../src/settings/SettingsPage.tsx';
import { DRAFT, DRAFT2, SESSION, draft, trialSet } from './authoring/fixtures.ts';
import { FakeEventSource, me, mockApi, renderWith, session, SPACE } from './helpers.tsx';
import { detail, instance, myPlugins, version } from './wb-fixtures.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '#/');
});

let seq = 0;
const ev = (payload: Record<string, unknown>) => ({ seq: ++seq, at: '2026-11-23T00:00:00Z', ...payload }) as never;

describe('规格 042 2026-11-23 插件变更与重启（P0-3）', () => {
  it('REQ-SES-010 有待生效的插件变更时会话头显示提示与立即重启', async () => {
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({
      'GET /api/me': { body: me },
      'GET /api/approvals?status=pending': { body: [] },
      'GET /api/sessions': { body: [session({ title: '随访', instanceClass: 'personal' })] },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
      'GET /api/me/instances': { body: [instance({ pendingComposition: true })] },
      'GET /api/sessions/55555555-5555-4555-8555-555555555555/skills': { body: { skills: [], partial: false } },
    });
    render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
    await userEvent.click((await screen.findAllByText('随访'))[0]!);
    const banner = await screen.findByTestId('session-restart-banner');
    expect(banner.textContent).toContain('插件变更将在重启实例后生效');
    expect(within(banner).getByTestId('restart-now')).toBeTruthy();
  });

  it('REQ-SES-010 设置页以中文显示实例状态，组合杂凑收在高级中', async () => {
    mockApi({
      'GET /api/me/instances': { body: [instance({ pendingComposition: true })] },
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
    });
    renderWith(<SettingsPage spaceId={SPACE} />);
    expect((await screen.findByTestId('instance-status')).textContent).toBe('插件变更待生效');
    expect(screen.getByTestId('settings-pending').textContent).toContain('插件变更将在重启实例后生效');
    const item = screen.getByTestId('instance-item');
    expect(item.textContent).not.toContain('ready');
    expect(item.textContent).not.toContain('abcdefabcdef');
    await userEvent.click(within(item).getByText('高级'));
    expect(item.textContent).toContain('abcdefabcdef');
  });
});

const entry = (over: Record<string, unknown>) => ({ source: 'platform', entryId: 'a1111111-1111-4111-8111-111111111111', packageName: '@demo/data', title: '合成数据插件', description: '合成', authorLabel: '古灵', categories: [], labels: [], updatedAt: '2026-11-19T00:00:00Z', latestVersion: '1.0.0', installState: 'install', ...over });

describe('规格 042 2026-11-23 数据插件与发现页（P1-3、P1-10）', () => {

  it('REQ-PLG-002 数据插件在发现页带标记，成员看到由管理员安装', async () => {
    mockApi({
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
      'GET /api/me/instances': { body: [] },
      [`GET /api/market/entries?spaceId=${SPACE}&sort=updated`]: { body: { entries: [entry({ kind: 'data' })], nextCursor: null } },
    });
    renderWith(<PluginsPage spaceId={SPACE} tab="discover" onTab={() => undefined} onOpen={() => undefined} />);
    const card = (await screen.findByText('合成数据插件')).closest('[data-testid="market-card"]') as HTMLElement;
    expect(within(card).getByTestId('data-plugin-tag').textContent).toBe('数据插件');
    expect(within(card).getByTestId('market-state').textContent).toBe('由管理员安装');
  });

  it('REQ-PLG-002 租户管理员可安装数据插件，但安装范围不含个人', async () => {
    mockApi({ 'POST /api/market/installs?dryRun=true': { body: { impact: { executable: true, rebuildOnNextStart: false }, dryRun: true } } });
    renderWith(<InstallDialog open entry={detail({ kind: 'data', versions: [version({ hints: ['executable', 'kernel-import', 'network-address'] })] }) as never} mine={myPlugins({ installScopes: ['member', 'space', 'tenant'] }) as never} spaceId={SPACE} onClose={() => undefined} />);
    const radios = within(await screen.findByTestId('scope-choice')).getAllByRole('radio').map((r) => r.closest('label')!.textContent);
    expect(radios).toEqual(['空间', '租户']);
    // P0-4: the hints in Chinese with a short explanation.
    const hints = screen.getByTestId('hint-tags').textContent ?? '';
    for (const h of ['含可执行代码', '引用内核模块', '含网络地址']) expect(hints).toContain(h);
    expect(hints).not.toContain('kernel-import');
    expect(screen.getByTestId('data-plugin-note')).toBeTruthy();
  });

  it('REQ-PLG-002 市场为空时说明原因与管理员该做什么', async () => {
    mockApi({
      [`GET /api/me/plugins?spaceId=${SPACE}`]: { body: myPlugins() },
      'GET /api/me/instances': { body: [] },
      [`GET /api/market/entries?spaceId=${SPACE}&sort=updated`]: { body: { entries: [], nextCursor: null } },
    });
    renderWith(<PluginsPage spaceId={SPACE} tab="discover" onTab={() => undefined} onOpen={() => undefined} />);
    const empty = await screen.findByTestId('discover-empty');
    expect(empty.textContent).toContain('市场里还没有可安装的插件');
    expect(empty.textContent).toContain('联系租户管理员');
  });
});

describe('规格 042 2026-11-23 创作会话（P1-4、P0-4）', () => {
  it('REQ-CH-008 同一目录的草稿合为一行，提交状态为中文，试用路径预填', async () => {
    mockApi({
      [`GET /api/authoring/sessions/${SESSION}/trials`]: { body: trialSet({ drafts: [draft({ id: DRAFT2, state: 'submitted', purpose: 'submit' }), draft({ id: DRAFT })] }) },
      'GET /api/authoring/submissions': { body: { submissions: [{ draftId: DRAFT2, title: '字数回声', version: '1.0.0', state: 'checking' }] } },
      'GET /api/me/instances': { body: [instance({ id: 'pa-1', instanceClass: 'authoring' })] },
    });
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} suggestedPath="plugins/authored-echo" />);
    const rows = await screen.findAllByTestId('draft-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('已提交');
    await userEvent.click(screen.getByTestId('drafts-show-all'));
    expect(screen.getAllByTestId('draft-row')).toHaveLength(2);
    expect((await screen.findByTestId('submission-state')).textContent).toBe('入库检查中');
    expect((screen.getByLabelText(/工作区中的插件目录/) as HTMLInputElement).value).toBe('plugins/authored-echo');
  });

  it('REQ-CH-008 创作会话显示欢迎说明；被转为试用请求的安装不显示失败', () => {
    seq = 0;
    renderWith(
      <Conversation
        session={session({ kind: 'authoring', instanceClass: 'personal' }) as never}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        welcome="欢迎（合成）"
        events={[
          ev({ type: 'user.message', text: '安装草稿' }),
          ev({ type: 'tool.call', toolCallId: 'p1', title: 'plugin_manager', status: 'failed', category: 'other', source: { kind: 'builtin' }, reportedBy: 'instance' }),
          ev({ type: 'authoring.trial-requested', requestId: 'r1', path: 'plugins/authored-echo', expiresAt: '2099-01-01T00:00:00Z' }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
        ]}
      />,
    );
    expect(screen.queryByTestId('welcome')).toBeNull(); // shown only before the first turn
    expect(screen.getAllByTestId('tool-status').map((t) => t.textContent)).toEqual(['已转为试用请求']);
  });
});

describe('规格 042 2026-11-23 工具卡片（P0-4）', () => {
  it('REQ-CH-008 skill 卡片显示标题与摘要，回复中不出现内部路径', () => {
    seq = 0;
    const output = '<skill_content name="wb-notes"><skill_resources>Base directory for this skill: /inst/dsh-home/x</skill_resources><skill_instructions># 示例 skill\n\n合成摘要。</skill_instructions></skill_content>';
    renderWith(
      <Conversation
        session={session({ instanceClass: 'personal' }) as never}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        events={[
          ev({ type: 'user.message', text: '加载' }),
          ev({ type: 'tool.call', toolCallId: 's1', title: 'skill', status: 'completed', category: 'skill', skillName: 'wb-notes', reportedBy: 'instance' }),
          ev({ type: 'tool.update', toolCallId: 's1', status: 'completed', output }),
          ev({ type: 'message.delta', text: `完成：${output}` }),
          ev({ type: 'turn.end', stopReason: 'end_turn' }),
        ]}
      />,
    );
    expect(screen.getByTestId('skill-title').textContent).toBe('示例 skill');
    expect(screen.getByTestId('skill-summary').textContent).toBe('合成摘要。');
    const reply = screen.getByTestId('reply').textContent ?? '';
    expect(reply).toBe('完成：〔已加载 skill /wb-notes〕');
    expect(document.body.textContent).not.toContain('/inst/');
  });
});

describe('规格 042 2026-11-23 提交到市场（P1-5）', () => {
  it('REQ-CH-008 提交成功后关闭对话框', async () => {
    const { SubmitDialog } = await import('../src/authoring/SubmitDialog.tsx');
    mockApi({
      [`GET /api/authoring/sessions/${SESSION}/plugin-dirs`]: { body: { dirs: [{ path: 'plugins/authored-echo', name: '@guling-e2e/authored-echo', version: '1.0.0' }], partial: false } },
      [`GET /api/authoring/reviewer-candidates?spaceId=${SPACE}`]: { body: { candidates: [{ candidateId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', displayName: '王管理员', fallback: false }] } },
      'POST /api/authoring/submissions': { status: 202, body: draft({ purpose: 'submit', state: 'packing' }) },
      [`GET /api/authoring/drafts/${DRAFT}`]: { body: draft({ purpose: 'submit', state: 'submitted' }) },
    });
    const onClose = vi.fn();
    renderWith(<SubmitDialog open sessionId={SESSION} spaceId={SPACE} onClose={onClose} pollMs={20} />);
    await userEvent.click(screen.getByLabelText('插件目录'));
    await userEvent.click(await screen.findByText('plugins/authored-echo（@guling-e2e/authored-echo@1.0.0）'));
    await userEvent.type(screen.getByLabelText('标题'), '合成回声');
    await userEvent.click(screen.getByLabelText('审核人'));
    await userEvent.click(await screen.findByText('王管理员'));
    await userEvent.click(screen.getByTestId('submit-ok'));
    await waitFor(() => expect(onClose).toHaveBeenCalled(), { timeout: 3000 });
  });
});

describe('规格 042 2026-11-23 回复与输入框（DSH 式）', () => {
  it('REQ-CH-008 回复按受限 Markdown 渲染，词内下划线保持原样，代码原样显示', async () => {
    const { SafeMarkdown } = await import('../src/components/SafeMarkdown.tsx');
    const { container } = renderWith(<SafeMarkdown breaks text={'工具 mcp__guling__kb 与 snake_case_name，_强调_ 与 **加粗**\n第二行 `a_b_c`\n\n```\nx__y <b>z</b>\n```'} />);
    expect(container.textContent).toContain('mcp__guling__kb');
    expect(container.textContent).toContain('snake_case_name');
    expect(container.querySelectorAll('em').length).toBe(1);
    expect(container.querySelector('em')!.textContent).toBe('强调');
    expect(container.querySelector('strong')!.textContent).toBe('加粗');
    expect(container.querySelector('code')!.textContent).toBe('a_b_c');
    expect(container.querySelector('pre')!.textContent).toBe('x__y <b>z</b>');
    expect(container.querySelector('b')).toBeNull();
  });

  it('REQ-CH-008 回复下有复制、赞、踩与分享；输入框下有加号、权限模式、模型与发送', async () => {
    seq = 0;
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: write }, configurable: true });
    const s = session({ instanceClass: 'personal' });
    // Spec 056 package D: feedback is stored on the server (no longer in localStorage).
    const calls = mockApi({ [`GET /api/sessions/${s.id}/feedback`]: { body: { feedback: [] } }, [`PUT /api/sessions/${s.id}/feedback/1`]: (b) => ({ body: { seq: 1, rating: (b as { rating: string }).rating, comment: null, updatedAt: '2026-11-28T08:00:00Z' } }) });
    renderWith(
      <Conversation
        session={s as never}
        selectedTool={undefined}
        onSelectTool={() => undefined}
        model={{ name: 'qwen-local', egress: false }}
        events={[ev({ type: 'user.message', text: '问' }), ev({ type: 'message.delta', text: '**答**' }), ev({ type: 'usage', used: 2000, size: 100000 }), ev({ type: 'turn.end', stopReason: 'end_turn' })]}
      />,
    );
    expect(screen.getByTestId('reply').querySelector('strong')!.textContent).toBe('答');
    await userEvent.click(screen.getByTestId('feedback-up'));
    expect(screen.getByTestId('feedback-up').getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(calls).toContainEqual({ key: `PUT /api/sessions/${s.id}/feedback/1`, body: { rating: 'up', comment: null } }));
    await userEvent.click(screen.getByTestId('feedback-down'));
    await waitFor(() => expect(calls).toContainEqual({ key: `PUT /api/sessions/${s.id}/feedback/1`, body: { rating: 'down', comment: null } }));
    expect(localStorage.getItem(`gl-feedback:${s.id}:1`)).toBeNull();
    // A dislike opens the comment box; closing it keeps the rating.
    await userEvent.click(await screen.findByText('不写了'));
    await userEvent.click(screen.getByTestId('share'));
    expect(write).toHaveBeenCalledWith(expect.stringContaining(`#/s/${s.id}`));
    expect(screen.getByTestId('permission-mode').textContent).toContain('工作区内修改');
    expect(screen.getByTestId('composer-model').textContent).toBe('qwen-local · 域内');
    expect(screen.getByTestId('status-line').textContent).toBe('1 轮 · 2,000 tok · 上下文 2%');
  });

  it('REQ-CH-008 侧栏有自动化任务入口（即将推出），会话链接可直接打开', async () => {
    const { parseRoute, formatRoute } = await import('../src/nav/route.ts');
    const id = '55555555-5555-4555-8555-555555555555';
    expect(parseRoute(`#/s/${id}`)).toEqual({ view: 'chat', session: id });
    expect(formatRoute({ view: 'automation' })).toBe('#/automation');
    vi.stubGlobal('EventSource', FakeEventSource);
    mockApi({ 'GET /api/me': { body: me }, 'GET /api/approvals?status=pending': { body: [] }, 'GET /api/sessions': { body: [] } });
    render(<App client={new QueryClient({ defaultOptions: { queries: { retry: false } } })} />);
    await userEvent.click(await screen.findByTestId('nav-automation'));
    expect((await screen.findByTestId('automation-page')).textContent).toContain('自动化任务即将推出');
    expect(location.hash).toBe('#/automation');
  });
});
