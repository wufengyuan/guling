// Spec 022 AC1 (REQ-MOD-002): the catalog page's backend choices come from the deployment (listModelBackends).
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelsPage } from '../../src/console/ModelsPage.tsx';
import { me, mockApi, renderWith } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

describe('REQ-MOD-002 控制台后端下拉框（规格 022 AC1）', () => {
  it('REQ-MOD-002 后端下拉框来自接口、未配置后端提示', async () => {
    mockApi({
      'GET /api/admin/models': { body: [{ name: 'old', backend: 'deepseek', backendModel: 'm', egress: true, keyRef: null, updatedAt: '2026-11-22T00:00:00Z' }] },
      'GET /api/admin/tenant/egress': { body: { allowed: false } },
      'GET /api/admin/model-backends': { body: [{ name: 'hosp-infer', egress: false }, { name: 'cloud-a', egress: true }] },
    });
    renderWith(<ModelsPage canManage tenantId={me.tenantId} />);
    // A catalog row naming a backend the deployment no longer has.
    expect(await screen.findByText('后端未配置')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /添加模型/ }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByText('hosp-infer'));
    expect(await screen.findByTitle('cloud-a（出域）')).toBeTruthy();
    expect(screen.queryByTitle('ollama')).toBeNull();
  });
});
