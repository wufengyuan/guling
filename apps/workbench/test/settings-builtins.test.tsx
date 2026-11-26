// Spec 055: 设置 › 内置插件 / Agent 预设 as in DSH — the card grid with the kernel's titles, mono ids and badges, details with
// the member's switch (or why it is locked), search, the preset selector; preset cards (新任务默认 / 内置 / 暂不支持), 创造模式
// entry, custom presets and the dashed "+ 让 Agent 帮我创建预设模式". Synthetic values only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewSessionDialog } from '../src/components/NewSessionDialog.tsx';
import { AgentPresets } from '../src/settings/AgentPresets.tsx';
import { BuiltinPlugins, stateUnder } from '../src/settings/BuiltinPlugins.tsx';
import { mockApi, renderWith, session, SPACE } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const MODES = [
  { id: 'standard', title: '标准模式', description: '处理代码、文件和资料，适合大多数任务。', kind: 'composition', disabledRows: [] },
  { id: 'ptc', title: 'PTC 模式', description: '更适合批量调用工具。', kind: 'unsupported', disabledRows: [], unsupportedReason: '古灵个人实例尚未验证 PTC 执行器，暂不可用。' },
  { id: 'minimal', title: '极简模式', description: '终端与图片读取。', kind: 'composition', disabledRows: ['tool-skill'] },
  { id: 'cordis', title: '创造模式', description: '用对话定制 DSH。', kind: 'authoring', disabledRows: [] },
];
const ROWS = [
  { id: 'agent-instructions', title: '工作区指令加载', description: '读取 AGENTS.md 等文件，为 AI 提供工作区规则。', session: true, state: 'enabled', toggleable: false, lockedReason: 'fixed' },
  { id: 'tool-bash', title: 'Bash 命令工具', description: '让 AI 执行 Bash 命令。', session: true, state: 'enabled', toggleable: true },
  { id: 'tool-pwsh', title: 'PowerShell 命令工具', description: '让 AI 执行 PowerShell 命令。', session: true, state: 'member-disabled', toggleable: true },
  { id: 'tool-skill', title: '技能工具', session: true, state: 'enabled', toggleable: true },
  { id: 'tool-web', title: '网页工具', session: true, state: 'platform-disabled', toggleable: false, lockedReason: 'platform' },
  { id: 'storage', title: '存储', description: '持久化存储。', session: false, state: 'enabled', toggleable: false, lockedReason: 'fixed' },
];
const card = (id: string) => screen.getAllByTestId('builtin-card').find((c) => c.getAttribute('data-row') === id)!;
const view = (o: Record<string, unknown> = {}) => ({ policy: 'personal', defaultPreset: 'standard', modes: MODES, rows: ROWS, ...o });

describe('规格 055 设置 › 内置插件', () => {
  it('REQ-SES-010 会话插件卡片：内核标题、等宽 id、已停用 / 平台已停用标签；全局插件默认收起，搜索时展开', async () => {
    mockApi({ [`GET /api/me/agent-settings?spaceId=${SPACE}`]: { body: view() } });
    renderWith(<BuiltinPlugins spaceId={SPACE} />);
    expect(await screen.findByText('查看内置部署的插件列表')).toBeTruthy();
    const cards = await screen.findAllByTestId('builtin-card');
    expect(cards.map((c) => c.getAttribute('data-row'))).toEqual(['agent-instructions', 'tool-bash', 'tool-pwsh', 'tool-skill', 'tool-web']);
    expect(within(cards[0]!).getByText('工作区指令加载')).toBeTruthy();
    expect(within(cards[1]!).getByText('tool-bash').className).toContain('gl-mono');
    expect(within(cards[2]!).getByTestId('builtin-badge').textContent).toBe('已停用');
    expect(within(cards[4]!).getByTestId('builtin-badge').textContent).toBe('平台已停用');
    expect(within(cards[1]!).queryByTestId('builtin-badge')).toBeNull();
    expect(screen.queryByText('存储')).toBeNull();
    await userEvent.type(screen.getByPlaceholderText('搜索插件'), '存储');
    expect((await screen.findAllByTestId('builtin-card')).map((c) => c.getAttribute('data-row'))).toEqual(['storage']);
  });

  it('REQ-PLG-003 展开详情：可停用的行有开关并提示重启后生效；平台停用与固定的行只写原因、没有开关', async () => {
    const calls = mockApi({
      [`GET /api/me/agent-settings?spaceId=${SPACE}`]: { body: view() },
      'PUT /api/me/agent-settings/rows/tool-bash': { body: view({ rows: ROWS.map((r) => (r.id === 'tool-bash' ? { ...r, state: 'member-disabled' } : r)) }) },
      'GET /api/me/instances': { body: [] },
    });
    renderWith(<BuiltinPlugins spaceId={SPACE} />);
    await screen.findAllByTestId('builtin-card');
    await userEvent.click(within(card('tool-web')).getByRole('button', { name: /网页工具/ }));
    expect(within(card('tool-web')).getByTestId('builtin-locked').textContent).toContain('不能在这里开启');
    expect(within(card('tool-web')).queryByTestId('builtin-switch')).toBeNull();
    await userEvent.click(within(card('agent-instructions')).getByRole('button', { name: /工作区指令加载/ }));
    expect(within(card('agent-instructions')).getByTestId('builtin-locked').textContent).toContain('不能停用');
    await userEvent.click(within(card('tool-bash')).getByRole('button', { name: /Bash 命令工具/ }));
    await userEvent.click(within(card('tool-bash')).getByTestId('builtin-switch'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/me/agent-settings/rows/tool-bash')?.body).toEqual({ spaceId: SPACE, enabled: false }));
    expect(await screen.findByTestId('builtin-restart-hint')).toBeTruthy();
    await waitFor(() => expect(card('tool-bash').getAttribute('data-state')).toBe('member-disabled'));
  });

  it('REQ-SES-010 预设选择器标出默认；查看极简模式时它不包含的行标为"预设未包含"', async () => {
    expect(stateUnder(ROWS[3] as never, MODES[2] as never)).toBe('preset-disabled');
    expect(stateUnder(ROWS[0] as never, MODES[2] as never)).toBe('enabled');
    expect(stateUnder({ ...ROWS[3], state: 'preset-disabled' } as never, MODES[0] as never)).toBe('enabled');
    mockApi({ [`GET /api/me/agent-settings?spaceId=${SPACE}`]: { body: view() } });
    renderWith(<BuiltinPlugins spaceId={SPACE} />);
    expect((await screen.findByTestId('builtin-mode-select')).textContent).toContain('标准模式（默认）');
  });

  it('本空间的内核没有个人组合时说明原因', async () => {
    mockApi({ [`GET /api/me/agent-settings?spaceId=${SPACE}`]: { body: view({ policy: null, modes: [], rows: [] }) } });
    renderWith(<BuiltinPlugins spaceId={SPACE} />);
    expect(await screen.findByText(/没有个人实例组合/)).toBeTruthy();
  });
});

const base = (o: Record<string, unknown> = {}) => ({
  [`GET /api/me/agent-settings?spaceId=${SPACE}`]: { body: view() },
  [`GET /api/spaces/${SPACE}/presets`]: { body: [{ name: 'default', title: '默认', description: '', revision: null, available: true, routes: { orchestrator: { name: 'm', egress: false } }, tools: [], instructions: '', presetId: null, publishedAt: null }, { name: 'ward-notes', title: '病区记录助手', description: '整理病区记录（合成）。', revision: 2, available: true, routes: { orchestrator: { name: 'm', egress: false } }, tools: [], instructions: '', presetId: 'p1', publishedAt: null }] },
  [`GET /api/me/preset-drafts?spaceId=${SPACE}`]: { body: [] },
  ...o,
});

describe('规格 055 设置 › Agent 预设', () => {

  it('REQ-SES-010 内置卡片：标准为新任务默认、PTC 灰显并写明原因；点极简设为默认', async () => {
    const calls = mockApi({ ...base(), 'PUT /api/me/agent-settings/default-preset': (b) => ({ body: view({ defaultPreset: (b as { preset: string }).preset }) }) });
    renderWith(<AgentPresets spaceId={SPACE} />);
    expect(await screen.findByText('选择 Agent 的工具和工作方式。日常任务用「标准模式」，扩展 DSH 的能力用「创造模式」。')).toBeTruthy();
    const cards = await screen.findAllByTestId('preset-card');
    expect(cards.map((c) => c.getAttribute('data-mode'))).toEqual(['standard', 'ptc', 'minimal', 'cordis']);
    expect(within(cards[0]!).getByTestId('preset-default-badge').textContent).toBe('新任务默认');
    expect(within(cards[2]!).getByText('内置')).toBeTruthy();
    expect(cards[1]!.getAttribute('aria-disabled')).toBe('true');
    expect(within(cards[1]!).getByTestId('preset-unsupported').textContent).toContain('暂不可用');
    await userEvent.click(cards[1]!);
    expect(calls.some((c) => c.key === 'PUT /api/me/agent-settings/default-preset')).toBe(false);
    await userEvent.click(cards[2]!);
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/me/agent-settings/default-preset')?.body).toEqual({ spaceId: SPACE, preset: 'minimal' }));
    await waitFor(() => expect(within(screen.getAllByTestId('preset-card')[2]!).queryByTestId('preset-default-badge')).toBeTruthy());
    await userEvent.click(within(cards[0]!).getByText('模式说明'));
    expect(await screen.findByText('标准模式 · 模式说明')).toBeTruthy();
  });

  it('REQ-PLG-005 创造模式进入创作会话；自定义 preset 可设为默认；"让 Agent 帮我创建预设模式"打开 Agent 工厂', async () => {
    const calls = mockApi({ ...base(), 'POST /api/authoring/sessions': { status: 201, body: { sessionId: 'a-1' } }, 'PUT /api/me/agent-settings/default-preset': { body: view({ defaultPreset: 'preset:ward-notes' }) } });
    const onAuthoring = vi.fn();
    const onFactory = vi.fn();
    renderWith(<AgentPresets spaceId={SPACE} onAuthoring={onAuthoring} onFactory={onFactory} />);
    const cordis = (await screen.findAllByTestId('preset-card'))[3]!;
    await userEvent.click(within(cordis).getByTestId('preset-enter-authoring'));
    await waitFor(() => expect(onAuthoring).toHaveBeenCalledWith('a-1'));
    const custom = await screen.findByTestId('custom-preset-card');
    expect(within(custom).getByText('病区记录助手')).toBeTruthy();
    await userEvent.click(custom);
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/me/agent-settings/default-preset')?.body).toEqual({ spaceId: SPACE, preset: 'preset:ward-notes' }));
    await userEvent.click(screen.getByTestId('preset-create'));
    expect(onFactory).toHaveBeenCalled();
  });

  it('没有 Agent 工厂权限时创建按钮停用', async () => {
    mockApi(base());
    renderWith(<AgentPresets spaceId={SPACE} factoryReason="需要本空间的开发者或负责人角色" />);
    expect(((await screen.findByTestId('preset-create')) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('规格 055 新建会话对话框预选成员的默认 preset', () => {
  it('REQ-SES-010 默认 preset 被预选；改选"默认"时明确发送 default', async () => {
    const presets = [
      { name: 'default', presetId: null, title: '默认', description: '', revision: null, publishedAt: null, routes: { orchestrator: { name: 'm', egress: false } }, tools: [], instructions: '', available: true },
      { name: 'ward-notes', presetId: 'p1', title: '病区记录助手', description: '合成', revision: 2, publishedAt: null, routes: { orchestrator: { name: 'm', egress: false } }, tools: [], instructions: '', available: true },
    ];
    const calls = mockApi({ [`GET /api/me/agent-settings?spaceId=${SPACE}`]: { body: view({ defaultPreset: 'preset:ward-notes' }) }, [`GET /api/spaces/${SPACE}/presets`]: { body: presets }, 'POST /api/sessions': { status: 201, body: session() } });
    renderWith(<NewSessionDialog open spaceId={SPACE} defaultPurpose="clinical" onCreated={() => undefined} onCancel={() => undefined} />);
    await waitFor(() => expect(screen.getByTestId('preset-select').textContent).toContain('病区记录助手'));
    await userEvent.click(screen.getByRole('combobox'));
    await screen.findAllByRole('option');
    await userEvent.click([...document.querySelectorAll('.ant-select-item-option')].find((o) => o.textContent === '默认')!);
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    await waitFor(() => expect(calls.filter((c) => c.key === 'POST /api/sessions')[0]?.body).toEqual({ spaceId: SPACE, purpose: 'clinical', preset: 'default' }));
  });
});
