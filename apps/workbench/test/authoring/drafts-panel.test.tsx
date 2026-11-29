// Spec 043 AC9 / AC13: the drafts panel — trial set, drafts with reasons, the residue note and "重置创作实例" (twice confirmed).
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tgzFileName } from '../../src/api/authoring.ts';
import { DraftsPanel, draftLoadCheck, resolveTrialPath } from '../../src/authoring/DraftsPanel.tsx';
import { mockApi, renderWith, SPACE } from '../helpers.tsx';
import { instance } from '../wb-fixtures.ts';
import { DRAFT, DRAFT2, SESSION, trialSet } from './fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const routes = { [`GET /api/authoring/sessions/${SESSION}/trials`]: { body: trialSet() }, 'GET /api/authoring/submissions': { body: { submissions: [] } }, 'GET /api/me/instances': { body: [instance({ id: 'pa-1', instanceClass: 'authoring', purpose: 'clinical' })] } };

describe('规格 043 工作台：草稿面板', () => {
  it('REQ-CH-008 创作会话显示创作（仅你可见）与草稿面板', async () => {
    mockApi(routes);
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    await screen.findAllByTestId('draft-row');
    const trials = screen.getByTestId('trial-set');
    expect(trials.textContent).toContain('@guling-e2e/authored-echo');
    expect(trials.textContent).toContain('重启后可用');
    const rows = screen.getAllByTestId('draft-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('abababababab');
    expect(rows[0]!.textContent).toContain('扫描通过');
    expect(rows[1]!.textContent).toContain('目录中有凭据、数据、文档或压缩文件');
    expect(rows[1]!.textContent).toContain('plugins/bad/data.CSV');
    expect(screen.getByTestId('restart-authoring')).toBeTruthy();
  });

  it('REQ-PLG-005 扫描通过的草稿可以导出插件包（.tgz 原样下载），被拒的草稿没有导出', async () => {
    const calls = mockApi({ ...routes, [`GET /api/authoring/drafts/${DRAFT}/package`]: { body: {} } });
    const created = vi.fn(() => 'blob:synthetic');
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: created, revokeObjectURL: vi.fn() }));
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    const rows = await screen.findAllByTestId('draft-row');
    expect(within(rows[1]!).queryByTestId('draft-export')).toBeNull();
    await userEvent.click(within(rows[0]!).getByTestId('draft-export'));
    await vi.waitFor(() => expect(calls.some((c) => c.key === `GET /api/authoring/drafts/${DRAFT}/package`)).toBe(true));
    await vi.waitFor(() => expect(created).toHaveBeenCalled());
    // only a plain npm-pack file name from Content-Disposition is used
    expect(tgzFileName('attachment; filename="synthetic-bmi-calc-0.1.0.tgz"')).toBe('synthetic-bmi-calc-0.1.0.tgz');
    expect(tgzFileName('attachment; filename="../x.sh"')).toBe('plugin.tgz');
  });

  it('REQ-PLG-005 试用中的草稿在创作实例 DSH 中加载失败时显示诊断，导出需再次确认', async () => {
    const diagnostic = 'unsupported JSON schema: schema.required is not supported by the value schema DSL';
    const effective = trialSet({ trials: [{ ...trialSet().trials[0], effective: true }] });
    const calls = mockApi({
      ...routes,
      [`GET /api/authoring/sessions/${SESSION}/trials`]: { body: effective },
      [`GET /api/sessions/${SESSION}/plugin-status`]: { body: { running: true, plugins: [{ packageName: '@guling-e2e/authored-echo', enabled: true, phase: 'failed', diagnostic }] } },
      [`GET /api/authoring/drafts/${DRAFT}/package`]: { body: {} },
    });
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => 'blob:synthetic'), revokeObjectURL: vi.fn() }));
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    expect((await screen.findByTestId('draft-load-diagnostic')).textContent).toContain(diagnostic);
    expect(screen.getByTestId('trial-load-diagnostic').textContent).toContain(diagnostic);
    expect(within(screen.getByTestId('trial-set')).getByTestId('plugin-load-status').textContent).toBe('加载失败');
    // the first click only asks; the package is exported after "仍然导出"
    await userEvent.click(within(screen.getAllByTestId('draft-row')[0]!).getByTestId('draft-export'));
    expect(calls.some((c) => c.key === `GET /api/authoring/drafts/${DRAFT}/package`)).toBe(false);
    await userEvent.click(await screen.findByTestId('draft-export-anyway'));
    await vi.waitFor(() => expect(calls.some((c) => c.key === `GET /api/authoring/drafts/${DRAFT}/package`)).toBe(true));
  });

  it('REQ-PLG-005 草稿的加载检查只认作为生效试用的这一个草稿', () => {
    const d = { id: DRAFT, rootName: '@x/p' };
    const failed = [{ packageName: '@x/p', enabled: true, phase: 'failed', diagnostic: 'boom' }];
    expect(draftLoadCheck(d, [{ draftId: DRAFT, effective: true }], failed)).toEqual({ kind: 'failed', diagnostic: 'boom' });
    // not yet effective, or another draft is the trial: the instance's status says nothing about this draft
    expect(draftLoadCheck(d, [{ draftId: DRAFT, effective: false }], failed)).toEqual({ kind: 'unverified' });
    expect(draftLoadCheck(d, [{ draftId: DRAFT2, effective: true }], failed)).toEqual({ kind: 'unverified' });
    expect(draftLoadCheck(d, [{ draftId: DRAFT, effective: true }], [{ packageName: '@x/p', enabled: true, phase: 'active' }])).toEqual({ kind: 'active' });
    expect(draftLoadCheck(d, [{ draftId: DRAFT, effective: true }], undefined)).toEqual({ kind: 'unverified' });
  });

  it('REQ-CH-008 草稿面板说明残留并提供重置创作实例（二次确认）', async () => {
    const calls = mockApi({ ...routes, [`POST /api/authoring/sessions/${SESSION}/reset`]: { status: 202, body: {} }, [`DELETE /api/authoring/drafts/${DRAFT2}`]: { status: 204 } });
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    expect((await screen.findByTestId('residue-note')).textContent).toContain('移除或替换草稿不会清理它在创作实例中留下的内容');
    await userEvent.click(screen.getByTestId('reset-authoring'));
    // the first confirmation only opens the second
    await userEvent.click(await screen.findByRole('button', { name: '继续重置' }));
    expect(calls.some((c) => c.key.endsWith('/reset'))).toBe(false);
    await userEvent.click(await screen.findByTestId('reset-confirm-2'));
    await vi.waitFor(() => expect(calls.find((c) => c.key === `POST /api/authoring/sessions/${SESSION}/reset`)?.body).toEqual({ confirm: true }));
    // removing a draft
    await userEvent.click(within(screen.getAllByTestId('draft-row')[1]!).getByTestId('draft-remove'));
    await vi.waitFor(() => expect(calls.some((c) => c.key === `DELETE /api/authoring/drafts/${DRAFT2}`)).toBe(true));
  });

  it('REQ-CH-008 草稿面板标明平台待审试用项并在其离开后提供重置工作区', async () => {
    const PTRIAL = '77777777-7777-4777-8777-777777777777';
    const platformItem = { id: PTRIAL, origin: 'review', reviewSource: 'platform', versionId: '0f0e0d0c-0b0a-4908-8706-050403020100', rootName: '@guling-e2e/platform-review-echo', rootVersion: '1.0.0', sha256: 'ef'.repeat(32), effective: true };
    let withItem = true;
    const calls = mockApi({
      ...routes,
      [`GET /api/authoring/sessions/${SESSION}/trials`]: () => ({ body: trialSet(withItem ? { trials: [...trialSet().trials, platformItem] } : {}) }),
      [`DELETE /api/authoring/review-trials/${PTRIAL}`]: { status: 204 },
      'POST /api/me/instances/pa-1/workspace/reset': { status: 204 },
    });
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    expect((await screen.findByTestId('platform-review-tag')).textContent).toBe('平台待审');
    expect(screen.getAllByTestId('platform-review-tag')).toHaveLength(1);
    expect(screen.queryByTestId('platform-review-left')).toBeNull();
    // removing it (the same DELETE as a tenant review item); after the refetch it is gone and the note points at reset
    withItem = false;
    await userEvent.click(within(screen.getByTestId('trial-set')).getAllByRole('button', { name: '移除' })[0]!);
    await vi.waitFor(() => expect(calls.some((c) => c.key === `DELETE /api/authoring/review-trials/${PTRIAL}`)).toBe(true));
    expect((await screen.findByTestId('platform-review-left')).textContent).toContain('平台待审项已离开；它在工作区中留下的内容不会自动清理');
    // security review M1: the offer is the workspace reset (resetting the instance keeps the workspace)
    expect(screen.getByTestId('platform-review-left').textContent).toContain('请重置工作区');
    await userEvent.click(screen.getByTestId('workspace-reset'));
    await userEvent.click(await screen.findByTestId('workspace-reset-confirm'));
    await vi.waitFor(() => expect(calls.find((c) => c.key === 'POST /api/me/instances/pa-1/workspace/reset')?.body).toEqual({ confirm: true }));
  });

  it('REQ-CH-008 创作实例因平台审核项失效而关闭或重启时草稿面板说明残留', async () => {
    mockApi(routes);
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} closedReason="review-item-invalid" />);
    expect((await screen.findByTestId('platform-review-left')).textContent).toContain('请重置工作区');
  });

  it('REQ-PLG-005 试用路径：目录名、包名、./ 前缀与绝对路径解析为工作区中唯一匹配的插件目录', () => {
    const dirs = [{ path: 'projects/bmi-calc', name: '@synthetic/bmi-calc' }, { path: 'projects/echo', name: 'echo' }, { path: 'old/echo', name: 'echo-old' }];
    expect(resolveTrialPath(' bmi-calc/ ', dirs)).toBe('projects/bmi-calc');
    expect(resolveTrialPath('./projects/bmi-calc', dirs)).toBe('projects/bmi-calc');
    expect(resolveTrialPath('@synthetic/bmi-calc', dirs)).toBe('projects/bmi-calc');
    expect(resolveTrialPath('/ws/projects/bmi-calc', dirs)).toBe('projects/bmi-calc');
    expect(resolveTrialPath('projects\\bmi-calc', dirs)).toBe('projects/bmi-calc');
    // ambiguous or unknown: sent as typed (the server validates)
    expect(resolveTrialPath('echo', dirs)).toBe('projects/echo');
    expect(resolveTrialPath('elsewhere/x', dirs)).toBe('elsewhere/x');
    expect(resolveTrialPath('x', [{ path: 'a/x', name: 'p1' }, { path: 'b/x', name: 'p2' }])).toBe('x');
  });

  it('REQ-PLG-005 试用路径：从工作区插件目录中选择后试用', async () => {
    const calls = mockApi({
      ...routes,
      [`GET /api/authoring/sessions/${SESSION}/plugin-dirs`]: { body: { dirs: [{ path: 'projects/bmi-calc', name: '@synthetic/bmi-calc', version: '0.1.0' }], partial: false } },
      [`POST /api/authoring/sessions/${SESSION}/trials`]: { status: 202, body: {} },
    });
    renderWith(<DraftsPanel sessionId={SESSION} spaceId={SPACE} />);
    await screen.findByTestId('trial-dir-picker');
    await userEvent.click(screen.getByRole('combobox', { name: '从工作区的插件目录中选择' }));
    await userEvent.click(await screen.findByText('projects/bmi-calc（@synthetic/bmi-calc@0.1.0）'));
    await userEvent.click(screen.getByTestId('try-path'));
    await vi.waitFor(() => expect(calls.find((c) => c.key === `POST /api/authoring/sessions/${SESSION}/trials`)?.body).toEqual({ path: 'projects/bmi-calc' }));
  });
});

