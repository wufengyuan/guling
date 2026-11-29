// Spec 054: 设置 › 模型 as in DSH — provider rows with a status dot, 编辑 / 删除, dashed "+ 添加模型提供商" for tenant
// admins; members see "由管理员配置" and pick their default model. Synthetic values only.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelProviders } from '../src/settings/ModelProviders.tsx';
import { mockApi, renderWith, SPACE } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const claude = { key: 'claude-gate', source: 'platform', displayName: 'anthropic / Claude', models: [{ name: 'claude', backendModel: 'claude-sonnet-4-5', egress: true, maxOutputTokens: 32000 }], status: { state: 'ok', code: 'ok', model: 'claude', testedAt: '2026-11-26T08:00:00.000Z' } };
const deepseek = { key: 'tp-deepseek', id: 'deepseek', source: 'tenant', kind: 'deepseek', displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: [{ name: 'deepseek.deepseek-chat', backendModel: 'deepseek-chat', egress: true, maxOutputTokens: 8192 }], status: { state: 'untested' } };

describe('规格 054 设置 › 模型', () => {
  it('REQ-MOD-002 成员：由管理员配置、没有添加 / 编辑 / 删除；状态圆点；可能出域；可选默认模型', async () => {
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: { body: { canManage: false, providers: [{ ...deepseek, baseUrl: undefined }, claude], defaultModel: null, spaceDefault: 'claude' } },
      'PUT /api/me/default-model': (b) => ({ body: { defaultModel: (b as { model: string }).model } }),
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    expect(await screen.findByText(/由管理员配置/)).toBeTruthy();
    const rows = await screen.findAllByTestId('provider-row');
    expect(rows.map((r) => r.getAttribute('data-key'))).toEqual(['tp-deepseek', 'claude-gate']);
    expect(screen.getAllByTestId('provider-dot').map((d) => d.getAttribute('data-state'))).toEqual(['untested', 'ok']);
    expect(screen.getAllByText('可能出域').length).toBe(2);
    expect(screen.queryByTestId('add-provider')).toBeNull();
    expect(screen.queryByTestId('row-edit')).toBeNull();
    expect(screen.queryByTestId('row-delete')).toBeNull();
    expect(screen.getByTestId('default-model').textContent).toContain('claude（空间缺省）');
    await userEvent.click(within(rows[0]!).getByTestId('set-default'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/me/default-model')?.body).toEqual({ spaceId: SPACE, model: 'deepseek.deepseek-chat' }));
  });

  it('REQ-MOD-002 管理员：添加提供商（密钥只写）后自动获取模型，编辑 / 删除只对租户提供商', async () => {
    let created = false;
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: () => ({ body: { canManage: true, providers: created ? [deepseek, claude] : [claude], defaultModel: null, spaceDefault: 'claude' } }),
      'POST /api/model-providers': () => ((created = true), { status: 201, body: deepseek }),
      'POST /api/model-providers/tp-deepseek/discover': { body: { ok: true, code: 'ok', models: ['deepseek-chat', 'deepseek-reasoner'] } },
      'POST /api/model-providers/tp-deepseek/test': { body: { state: 'ok', code: 'ok', model: 'deepseek.deepseek-chat', testedAt: '2026-11-26T08:00:00.000Z' } },
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    expect(await screen.findByText('填入各提供商的 API 密钥即可使用其模型。')).toBeTruthy();
    // The platform row: test and edit (key / added models), never delete.
    const platformRow = (await screen.findAllByTestId('provider-row'))[0]!;
    expect(within(platformRow).getByText('平台提供')).toBeTruthy();
    expect(within(platformRow).queryByTestId('row-delete')).toBeNull();
    await userEvent.click(screen.getByTestId('add-provider'));
    // The editor opens inline at the bottom (no modal), with 自定义设置 expanded for a new provider.
    expect(within(screen.getByTestId('provider-row-new')).getByTestId('provider-editor')).toBeTruthy();
    fireEvent.change(await screen.findByTestId('provider-name'), { target: { value: 'DeepSeek' } });
    fireEvent.change(screen.getByTestId('provider-url'), { target: { value: 'https://api.deepseek.com/v1' } });
    fireEvent.change(screen.getByTestId('provider-key'), { target: { value: 'sk-synthetic-0123456789' } });
    await userEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/model-providers/tp-deepseek/discover')).toBe(true));
    expect(calls.find((c) => c.key === 'POST /api/model-providers')?.body).toEqual({ kind: 'openai-compatible', displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-synthetic-0123456789' });
    expect((await screen.findByTestId('provider-note')).textContent).toContain('已获取 2 个模型');
    // The key field is emptied after saving: it is never shown again.
    expect((screen.getByTestId('provider-key') as HTMLInputElement).value).toBe('');
    await userEvent.click(screen.getByTestId('provider-test'));
    await waitFor(() => expect(screen.getByTestId('provider-note').textContent).toContain('连接成功'));
    // No GET ever returns a key.
    expect(JSON.stringify(calls.filter((c) => c.key.startsWith('GET')))).not.toContain('sk-synthetic');
  });

  it('REQ-MOD-002 管理员：编辑在行内展开——API 密钥留空使用已保存凭据，自定义设置默认收起，取消 / 保存', async () => {
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: { body: { canManage: true, providers: [deepseek, claude], defaultModel: null, spaceDefault: 'claude' } },
      'PATCH /api/model-providers/tp-deepseek': { body: deepseek },
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    const row = (await screen.findAllByTestId('provider-row'))[0]!;
    await userEvent.click(within(row).getByTestId('row-edit'));
    const editor = within(row).getByTestId('provider-editor');
    expect(within(editor).getByTestId('provider-key').getAttribute('placeholder')).toBe('留空使用已保存凭据');
    expect(within(editor).getByText('自定义设置')).toBeTruthy();
    expect(within(editor).getByTestId('provider-cancel').textContent).toContain('取消');
    await userEvent.click(within(editor).getByTestId('provider-save'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PATCH /api/model-providers/tp-deepseek')?.body).toEqual({ displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], maxOutputTokens: {} }));
    await userEvent.click(within(editor).getByTestId('provider-cancel'));
    await waitFor(() => expect(screen.queryByTestId('provider-editor')).toBeNull());
  });

  it('2026-11-29 回复上限：模型旁显示生效的上限；编辑时按模型填写（留空为缺省），随模型清单一起保存', async () => {
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: { body: { canManage: true, providers: [deepseek, claude], defaultModel: null, spaceDefault: 'claude' } },
      'PATCH /api/model-providers/tp-deepseek': { body: deepseek },
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    const row = (await screen.findAllByTestId('provider-row'))[0]!;
    expect(within(row).getByTestId('model-cap').textContent).toBe('≤8192');
    await userEvent.click(within(row).getByTestId('row-edit'));
    const editor = within(row).getByTestId('provider-editor');
    const field = within(editor).getByTestId('reply-cap');
    const cap = field.tagName === 'INPUT' ? field : field.querySelector('input')!;
    expect(cap.getAttribute('placeholder')).toBe('缺省 8192');
    fireEvent.change(cap, { target: { value: '4096' } });
    fireEvent.blur(cap);
    await userEvent.click(within(editor).getByTestId('provider-save'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PATCH /api/model-providers/tp-deepseek')?.body).toEqual({ displayName: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], maxOutputTokens: { 'deepseek-chat': 4096 } }));
  });

  it('REQ-MOD-002 平台行（auth: tenant）：管理员可填本单位的密钥（只写），不能改地址或模型', async () => {
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: { body: { canManage: true, providers: [{ ...claude, keyEditable: true, keyOverridden: false }], defaultModel: null, spaceDefault: 'claude' } },
      'PATCH /api/model-providers/claude-gate': { body: { ...claude, keyEditable: true, keyOverridden: true, status: { state: 'untested' } } },
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    const row = (await screen.findAllByTestId('provider-row'))[0]!;
    expect(within(row).queryByTestId('row-delete')).toBeNull();
    await userEvent.click(within(row).getByTestId('row-edit'));
    const editor = within(row).getByTestId('provider-editor');
    fireEvent.change(within(editor).getByTestId('provider-key'), { target: { value: 'sk-synthetic-tenant-own-01' } });
    await userEvent.click(within(editor).getByTestId('provider-save'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PATCH /api/model-providers/claude-gate')?.body).toEqual({ apiKey: 'sk-synthetic-tenant-own-01' }));
    expect((await within(editor).findByTestId('provider-note')).textContent).toContain('下一次请求即使用它');
  });

  it('2026-11-27 成员：看到"+ 添加模型提供商"与"我的提供商"分组，添加的是只自己可用的提供商；可设为默认', async () => {
    const mine = { key: 'mp-own00001', id: 'own00001', source: 'personal', kind: 'openai-compatible', displayName: '我的提供商', baseUrl: 'https://api.example.test/v1', models: [{ name: 'mp-own00001.gpt-x', backendModel: 'gpt-x', egress: true }], status: { state: 'untested' } };
    let created = false;
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: () => ({ body: { canManage: false, canAddPersonal: true, providers: created ? [mine, claude] : [claude], defaultModel: null, spaceDefault: 'claude' } }),
      'POST /api/model-providers': () => ((created = true), { status: 201, body: { ...mine, models: [] } }),
      'POST /api/model-providers/mp-own00001/discover': { body: { ok: true, code: 'ok', models: ['gpt-x'] } },
      'PUT /api/me/default-model': (b) => ({ body: { defaultModel: (b as { model: string }).model } }),
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    expect(await screen.findByText('由管理员配置的模型对全单位可用；你也可以添加自己的提供商（只你可用）。')).toBeTruthy();
    // Members cannot touch the admin's rows.
    expect(within((await screen.findAllByTestId('provider-row'))[0]!).queryByTestId('row-edit')).toBeNull();
    await userEvent.click(screen.getByTestId('add-provider'));
    expect(screen.queryByTestId('provider-scope')).toBeNull();
    expect(screen.getByText(/只你可见、只你的会话可以使用/)).toBeTruthy();
    fireEvent.change(await screen.findByTestId('provider-name'), { target: { value: '我的提供商' } });
    fireEvent.change(screen.getByTestId('provider-url'), { target: { value: 'https://api.example.test/v1' } });
    fireEvent.change(screen.getByTestId('provider-key'), { target: { value: 'sk-synthetic-own-0001' } });
    await userEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /api/model-providers')?.body).toEqual({ scope: 'personal', kind: 'openai-compatible', displayName: '我的提供商', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-synthetic-own-0001' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/model-providers/mp-own00001/discover')).toBe(true));
    await userEvent.click(screen.getByTestId('provider-cancel'));
    const group = await screen.findByTestId('group-personal');
    const row = within(group).getByTestId('provider-row');
    expect(row.getAttribute('data-key')).toBe('mp-own00001');
    expect(within(row).getByText('只你可用')).toBeTruthy();
    expect(within(row).getByTestId('row-edit')).toBeTruthy();
    expect(within(row).getByTestId('row-delete')).toBeTruthy();
    expect(screen.getByTestId('group-shared').textContent).toBe('由管理员配置');
    await userEvent.click(within(row).getByTestId('set-default'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PUT /api/me/default-model')?.body).toEqual({ spaceId: SPACE, model: 'mp-own00001.gpt-x' }));
  });

  it('2026-11-27 管理员添加时可选"全单位"或"只我自己"', async () => {
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: { body: { canManage: true, canAddPersonal: true, providers: [claude], defaultModel: null, spaceDefault: 'claude' } },
      'POST /api/model-providers': { status: 201, body: { key: 'mp-own00002', id: 'own00002', source: 'personal', kind: 'openai-compatible', displayName: 'X', baseUrl: 'https://x.example.test/v1', models: [], status: { state: 'untested' } } },
      'POST /api/model-providers/mp-own00002/discover': { body: { ok: true, code: 'ok', models: [] } },
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    await userEvent.click(await screen.findByTestId('add-provider'));
    expect(screen.getByTestId('provider-scope')).toBeTruthy();
    await userEvent.click(screen.getByText('只我自己'));
    fireEvent.change(await screen.findByTestId('provider-name'), { target: { value: 'X' } });
    fireEvent.change(screen.getByTestId('provider-url'), { target: { value: 'https://x.example.test/v1' } });
    fireEvent.change(screen.getByTestId('provider-key'), { target: { value: 'sk-synthetic-own-0002' } });
    await userEvent.click(screen.getByTestId('provider-save'));
    await waitFor(() => expect((calls.find((c) => c.key === 'POST /api/model-providers')?.body as { scope?: string } | undefined)?.scope).toBe('personal'));
  });

  it('2026-11-27 平台行：管理员可添加模型名（同一地址与密钥）、获取模型列表；平台配置的模型只列出', async () => {
    const calls = mockApi({
      [`GET /api/model-providers?spaceId=${SPACE}`]: { body: { canManage: true, providers: [{ ...claude, keyEditable: true, keyOverridden: false }], defaultModel: null, spaceDefault: 'claude' } },
      'POST /api/model-providers/claude-gate/discover': { body: { ok: true, code: 'ok', models: ['claude-opus-4-1', 'claude-haiku-4-5'] } },
      'PATCH /api/model-providers/claude-gate': { body: { ...claude, keyEditable: true, models: [...claude.models, { name: 'claude-opus-4-1', backendModel: 'claude-opus-4-1', egress: true, custom: true }] } },
    });
    renderWith(<ModelProviders spaceId={SPACE} />);
    const row = (await screen.findAllByTestId('provider-row'))[0]!;
    await userEvent.click(within(row).getByTestId('row-edit'));
    const editor = within(row).getByTestId('provider-editor');
    expect(within(editor).getByText(/平台配置的模型：claude-sonnet-4-5/)).toBeTruthy();
    await userEvent.click(within(editor).getByTestId('provider-discover'));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/model-providers/claude-gate/discover')).toBe(true));
    const select = within(editor).getByTestId('platform-models-select');
    await userEvent.click(select.querySelector('input')!);
    await userEvent.click(await screen.findByTitle('claude-opus-4-1'));
    await userEvent.click(within(editor).getByTestId('provider-save'));
    await waitFor(() => expect(calls.find((c) => c.key === 'PATCH /api/model-providers/claude-gate')?.body).toEqual({ models: ['claude-opus-4-1'], maxOutputTokens: {} }));
  });
});
