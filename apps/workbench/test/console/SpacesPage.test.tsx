// Spec 040 AC2 (workbench): the "本地工具" switch with its scope, and the count of members whose instances carry
// executable plugins while local tools are off. Synthetic data only.
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpaceConfigForm } from '../../src/console/SpacesPage.tsx';
import { SPACE, mockApi, renderWith } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const config = { modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical', breakGlassMaxMinutes: 0, grantRequestsAllowed: false };

describe('REQ-KER-010 空间"本地工具"开关（规格 040 AC2）', () => {
  it('REQ-KER-010 空间配置页显示本地工具开关与范围说明', async () => {
    const calls = mockApi({
      [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 3, kernelVersion: null, config: { ...config, localTools: true } } },
      'GET /api/admin/models': { body: [] },
      [`PUT /api/admin/spaces/${SPACE}/config`]: (body) => ({ body: { revision: 4, kernelVersion: null, config: (body as { config: unknown }).config } }),
    });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite />);
    const box = await screen.findByRole('checkbox', { name: '本地工具' });
    expect((box as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('关闭后成员实例中 DSH 内置的命令与文件工具不可用；已安装的含代码插件仍会在实例沙箱内运行')).toBeTruthy();
    await userEvent.click(box);
    await userEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect((calls.find((c) => c.key.startsWith('PUT'))?.body as { config: { localTools: boolean } } | undefined)?.config.localTools).toBe(false));
  });

  it('REQ-KER-010 控制台在关闭本地工具时显示装有可执行插件的成员数', async () => {
    mockApi({ [`GET /api/admin/spaces/${SPACE}/config`]: { body: { revision: 3, kernelVersion: null, config: { ...config, localTools: false }, executablePluginMembers: 2 } }, 'GET /api/admin/models': { body: [] } });
    renderWith(<SpaceConfigForm spaceId={SPACE} canWrite />);
    expect(await screen.findByText('本空间有 2 名成员的实例装有含代码的插件')).toBeTruthy();
  });
});
