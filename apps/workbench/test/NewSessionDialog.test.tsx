import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewSessionDialog } from '../src/components/NewSessionDialog.tsx';
import { SPACE, mockApi, renderWith as render, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const posts = (calls: { key: string; body: unknown }[]) => calls.filter((c) => c.key === 'POST /api/sessions');
const checked = () => screen.getAllByRole('radio').filter((r) => (r as HTMLInputElement).checked).map((r) => r.closest('label')!.textContent);

describe('REQ-CH-001 AC4 新建会话', () => {
  it('defaults to clinical, sends no preset, and returns the created session', async () => {
    const calls = mockApi({ 'POST /api/sessions': { status: 201, body: session() } });
    const onCreated = vi.fn();
    render(<NewSessionDialog open spaceId={SPACE} defaultPurpose="clinical" onCreated={onCreated} onCancel={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect(posts(calls)[0]!.body).toEqual({ spaceId: SPACE, purpose: 'clinical' });
    expect(onCreated).toHaveBeenCalled();
  });

  it('shows the server message when creation fails (503)', async () => {
    mockApi({ 'POST /api/sessions': { status: 503, body: { code: 'unavailable', message: '内核运行时暂不可用，请稍后再试' } } });
    render(<NewSessionDialog open spaceId={SPACE} defaultPurpose="clinical" onCreated={() => undefined} onCancel={() => undefined} />);
    await userEvent.click(screen.getByText('质控审计'));
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect(await screen.findByText('内核运行时暂不可用，请稍后再试')).toBeTruthy();
  });
});

describe('REQ-TEN-004 REQ-TEN-005 规格 017 AC1 默认用途', () => {
  it("preselects the space's defaultPurpose; the user can change it; purpose is always sent", async () => {
    const calls = mockApi({ 'POST /api/sessions': { status: 201, body: session({ purpose: 'qc_audit' }) } });
    const { unmount } = render(<NewSessionDialog open spaceId={SPACE} defaultPurpose="research" onCreated={() => undefined} onCancel={() => undefined} />);
    expect(checked()).toEqual(['科研']);
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect(posts(calls)[0]!.body).toEqual({ spaceId: SPACE, purpose: 'research' });
    unmount();
    render(<NewSessionDialog open spaceId={SPACE} defaultPurpose="research" onCreated={() => undefined} onCancel={() => undefined} />);
    await userEvent.click(screen.getByText('质控审计'));
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect(posts(calls)[1]!.body).toEqual({ spaceId: SPACE, purpose: 'qc_audit' });
  });
});

const PRESETS = [
  { name: 'default', presetId: null, title: '默认', description: '空间默认配置', revision: null, publishedAt: null, routes: { orchestrator: { name: 'guling-default', egress: false } }, tools: [], instructions: '', available: true },
  { name: 'discharge', presetId: '88888888-8888-4888-8888-888888888888', title: '出院小结助手', description: '合成描述', revision: 2, publishedAt: '2026-11-16T00:00:00Z', routes: { orchestrator: { name: 'local-qwen', egress: false }, executor: { name: 'cloud-exec', egress: true } }, tools: ['synth_lab_results'], instructions: '# 角色\n<b>你是出院小结助手</b>', available: true },
  { name: 'cloudy', presetId: '99999999-9999-4999-8999-999999999999', title: '不可用助手', description: '', revision: 1, publishedAt: '2026-11-16T00:00:00Z', routes: { orchestrator: { name: 'x', egress: true } }, tools: [], instructions: '', available: false, unavailableReason: 'route-unavailable' },
];

describe('REQ-CH-001 新建会话对话框列出空间 preset（规格 036 AC11）', () => {
  it('REQ-CH-001 新建会话对话框列出空间 preset', async () => {
    const calls = mockApi({ [`GET /api/spaces/${SPACE}/presets`]: { body: PRESETS }, 'POST /api/sessions': { status: 201, body: session() } });
    render(<NewSessionDialog open spaceId={SPACE} defaultPurpose="clinical" onCreated={() => undefined} onCancel={() => undefined} />);
    await userEvent.click(screen.getByRole('combobox'));
    await screen.findAllByRole('option');
    expect([...document.querySelectorAll('.ant-select-item-option')].map((o) => o.textContent)).toEqual(['默认', '出院小结助手 · 第 2 版', '不可用助手 · 第 1 版']);
    // Unavailable: greyed out (not selectable).
    expect(document.querySelector('.ant-select-item-option-disabled')?.textContent).toBe('不可用助手 · 第 1 版');
    await userEvent.click([...document.querySelectorAll('.ant-select-item-option')].find((o) => o.textContent === '出院小结助手 · 第 2 版')!);
    const details = await screen.findByTestId('preset-details');
    expect(details.textContent).toContain('合成描述');
    expect(within(details).getByText(/local-qwen · 域内/)).toBeTruthy();
    expect(within(details).getByText(/cloud-exec · 可能出域/)).toBeTruthy();
    await userEvent.click(within(details).getByText('查看说明'));
    // Plain text: the markup is shown, never rendered.
    expect((await screen.findByTestId('preset-instructions')).textContent).toBe('# 角色\n<b>你是出院小结助手</b>');
    expect(document.querySelector('[data-testid="preset-instructions"] b')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    await waitFor(() => expect(posts(calls)[0]!.body).toEqual({ spaceId: SPACE, purpose: 'clinical', preset: 'discharge' }));
  });

  it('falls back to "默认" only when the list cannot be loaded', async () => {
    const calls = mockApi({ [`GET /api/spaces/${SPACE}/presets`]: { status: 503, body: { code: 'unavailable', message: 'x' } }, 'POST /api/sessions': { status: 201, body: session() } });
    render(<NewSessionDialog open spaceId={SPACE} defaultPurpose="clinical" onCreated={() => undefined} onCancel={() => undefined} />);
    expect(await screen.findByTestId('preset-list-failed')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect(posts(calls)[0]!.body).toEqual({ spaceId: SPACE, purpose: 'clinical' });
  });
});
