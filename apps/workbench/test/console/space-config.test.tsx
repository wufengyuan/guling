// Spec 045 T006 (AC2): the space configuration drawer switches members' personal installs and keeps the other keys.
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpaceConfigForm } from '../../src/console/SpacesPage.tsx';
import { SPACE, mockApi, renderWith } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

describe('AC2 空间配置', () => {
  it('REQ-TEN-004 空间配置抽屉可开关成员个人安装并保留其他配置', async () => {
    const config = { modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical', localTools: true, authoringToolAllowlist: [{ entryId: 'conn-1', tool: 't1' }], allowMemberPluginInstalls: true };
    const calls = mockApi({
      [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 3, kernelVersion: null, config } },
      'GET /api/admin/models': { body: [] },
      [`PUT /api/admin/spaces/${SPACE}/config`]: { body: { revision: 4, kernelVersion: null, config } },
    });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite />);
    const box = await screen.findByLabelText('允许成员个人安装');
    expect((box as HTMLInputElement).checked).toBe(true);
    await userEvent.click(box);
    expect(await screen.findByTestId('member-installs-impact')).toBeTruthy();
    await userEvent.click(screen.getByLabelText('本地工具'));
    expect(await screen.findByTestId('local-tools-impact')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: '保存配置' }));
    const put = calls.find((c) => c.key === `PUT /api/admin/spaces/${SPACE}/config`)!.body as { revision: number; config: Record<string, unknown> };
    expect(put.revision).toBe(3);
    expect(put.config.allowMemberPluginInstalls).toBe(false);
    expect(put.config.localTools).toBe(false);
    expect(put.config.authoringToolAllowlist).toEqual([{ entryId: 'conn-1', tool: 't1' }]);
  });

  it('REQ-TEN-004 审计员只读', async () => {
    mockApi({ [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 1, kernelVersion: null, config: { modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical' } } } });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite={false} />);
    expect(((await screen.findByLabelText('允许成员个人安装')) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: '保存配置' })).toBeNull();
  });
});

describe('REQ-KER-003 控制台按 executorStatus 显示执行者状态', () => {
  it('REQ-KER-003 空间配置页的执行者状态文案', async () => {
    const base = { modelRoute: { executor: 'local-exec' }, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical' };
    mockApi({ [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 1, kernelVersion: null, config: base, executorStatus: { state: 'per-session-ready', ceiling: 'L3', parentRouteInDomain: false, model: 'local-exec' } } } });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite={false} />);
    const box = await screen.findByTestId('executor-status');
    expect(box.textContent).toContain('执行模型在域内：执行者可见 L3（按用途）');
    expect(box.textContent).toContain('执行者看过高敏数据后只交回结构化结果');
  });
});
