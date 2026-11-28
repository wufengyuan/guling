// Spec 056 package C (module 10): the 记忆管理 page — four tabs; candidates confirmed / rejected through the API; the
// 偏好与约定 text editable; the member tab shows counts only; the object tab says it is not open. Synthetic data only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryPage } from '../../src/console/memory/MemoryPage.tsx';
import { me, mockApi, renderWith, SPACE } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

const DOC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ADMIN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const item = (over: Record<string, unknown> = {}) => ({
  id: '77777777-7777-4777-8777-777777777777', scope: 'space', spaceId: SPACE, status: 'candidate', source: 'suggested',
  content: "本科室随访电话统一称'随访专线'（合成）", proposedBy: DOC, proposedByName: '演示医生', confirmedBy: null,
  createdAt: '2026-11-28T00:00:00Z', confirmedAt: null, updatedAt: '2026-11-28T00:00:00Z', revision: 2, mine: false, canConfirm: true, canEdit: true, ...over,
});
const base = {
  'GET /api/admin/spaces': { body: [{ id: SPACE, name: '心内科', status: 'active' }] },
  'GET /api/admin/memory/summary': { body: { tenantCandidates: 0, spaceCandidates: [{ spaceId: SPACE, count: 1 }], members: [{ memberId: DOC, count: 3 }] } },
  [`GET /api/instructions/tenant/${me.tenantId}`]: { body: { content: '术语以院内术语表为准（合成）' } },
  'GET /api/memory?scope=tenant': { body: [] },
  [`GET /api/instructions/space/${SPACE}`]: { body: { content: '' } },
  [`GET /api/memory?scope=space&spaceId=${SPACE}`]: { body: [item()] },
  'GET /api/admin/members': { body: [{ id: DOC, login: 'doctor', displayName: '演示医生', status: 'active', tenantRoles: [] }, { id: ADMIN, login: 'admin', displayName: '管理员', status: 'active', tenantRoles: ['tenant_admin'] }] },
};

describe('REQ-MEM-002 控制台记忆管理（规格 056 包 C）', () => {
  it('REQ-MEM-001 四个标签：租户偏好可编辑保存，空间候选可确认，成员只有计数，对象未开放', async () => {
    const calls = mockApi({
      ...base,
      [`PUT /api/instructions/tenant/${me.tenantId}`]: { status: 204 },
      'POST /api/memory/77777777-7777-4777-8777-777777777777/confirm': { body: item({ status: 'confirmed', canConfirm: false }) },
    });
    renderWith(<MemoryPage tenantId={me.tenantId} isAdmin ownedSpaces={[]} />);
    const editor = await screen.findByDisplayValue('术语以院内术语表为准（合成）');
    await userEvent.clear(editor);
    await userEvent.type(editor, '回复使用简体中文（合成）');
    await userEvent.click(within(screen.getByTestId('instructions-tenant')).getByRole('button', { name: /^保\s?存$/ }));
    await waitFor(() => expect(calls.some((c) => c.key === `PUT /api/instructions/tenant/${me.tenantId}`)).toBe(true));
    expect(calls.find((c) => c.key.startsWith('PUT /api/instructions'))!.body).toEqual({ content: '回复使用简体中文（合成）' });

    await userEvent.click(screen.getByRole('tab', { name: /空间/ }));
    const row = await screen.findByTestId('memory-item');
    expect(within(row).getByText('待确认')).toBeTruthy();
    expect(within(row).getByText(/提出：演示医生/)).toBeTruthy();
    await userEvent.click(within(row).getByRole('button', { name: /^确\s?认$/ }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/memory/77777777-7777-4777-8777-777777777777/confirm')).toBe(true));
    // The revision the manager saw goes with the confirmation.
    expect(calls.find((c) => c.key.endsWith('/confirm'))!.body).toEqual({ revision: 2 });

    await userEvent.click(screen.getByRole('tab', { name: '成员' }));
    const members = await screen.findByTestId('memory-members');
    expect(await within(members).findByText('演示医生（doctor）')).toBeTruthy();
    expect(within(members).getByText('3')).toBeTruthy();
    // Counts only: no member memory content is requested.
    expect(calls.some((c) => c.key.includes('scope=member'))).toBe(false);

    await userEvent.click(screen.getByRole('tab', { name: '对象' }));
    expect((await screen.findByTestId('memory-object')).textContent).toContain('未开放');
  });

  it('REQ-MEM-002 添加空间记忆、拒绝候选；服务器的敏感内容拒绝原样提示', async () => {
    const calls = mockApi({
      ...base,
      'POST /api/memory': (body) => (String((body as { content: string }).content).includes('138')
        ? { status: 400, body: { code: 'sensitive-content', message: '内容疑似包含敏感信息（手机号）', traceId: 't' } }
        : { status: 201, body: item({ id: '88888888-8888-4888-8888-888888888888', status: 'confirmed', source: 'manual', content: (body as { content: string }).content, canConfirm: false }) }),
      'POST /api/memory/77777777-7777-4777-8777-777777777777/reject': { status: 204 },
    });
    renderWith(<MemoryPage tenantId={me.tenantId} isAdmin={false} ownedSpaces={[{ id: SPACE, name: '心内科' }]} />);
    // A space owner lands on the space tab.
    const list = await screen.findByTestId('memory-list-space');
    const input = within(list).getByLabelText('新记忆');
    await userEvent.type(input, '回访电话 13800138000');
    await userEvent.click(within(list).getByRole('button', { name: /^添\s?加$/ }));
    expect(await screen.findByText('内容疑似包含敏感信息（手机号）')).toBeTruthy();
    await userEvent.clear(input);
    await userEvent.type(input, '病程记录按 SOAP 格式（合成）');
    await userEvent.click(within(list).getByRole('button', { name: /^添\s?加$/ }));
    await waitFor(() => expect(calls.filter((c) => c.key === 'POST /api/memory').length).toBe(2));
    expect(calls.filter((c) => c.key === 'POST /api/memory').at(-1)!.body).toEqual({ scope: 'space', content: '病程记录按 SOAP 格式（合成）', spaceId: SPACE });
    await userEvent.click(within(await screen.findByTestId('memory-item')).getByRole('button', { name: /^拒\s?绝$/ }));
    // The confirmation popover's own button.
    await userEvent.click(within(await screen.findByRole('tooltip')).getByRole('button', { name: /^拒\s?绝$/ }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/memory/77777777-7777-4777-8777-777777777777/reject')).toBe(true));
    // The member tab tells an owner that counts are for tenant admins.
    await userEvent.click(screen.getByRole('tab', { name: '成员' }));
    expect(await screen.findByText(/只有租户管理员可以查看/)).toBeTruthy();
  });
});
