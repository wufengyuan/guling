// Spec 045 T006 (AC2): the permission page renders the shared expectation table (the server's isolation test asserts the
// same table cell by cell with exact status codes).
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MATRIX_ROLES, PERMISSION_MATRIX } from '@guling/contracts';
import { PermissionsPage, cellText } from '../../src/console/PermissionsPage.tsx';
import { renderWith } from '../helpers.tsx';

describe('AC2 权限说明', () => {
  it('REQ-CH-009 权限说明表与服务端授权期望表一致', () => {
    renderWith(<PermissionsPage />);
    expect(screen.getByText('界面只是显示，每个请求都由服务端判定')).toBeTruthy();
    const table = screen.getByTestId('permissions-table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(PERMISSION_MATRIX.length);
    PERMISSION_MATRIX.forEach((row, i) => {
      const cells = within(rows[i]!).getAllByRole('cell').map((c) => c.textContent);
      expect(cells[1]).toBe(row.capability);
      expect(cells.slice(2)).toEqual(MATRIX_ROLES.map((r) => cellText(row.cells[r], r, row)));
    });
    expect(cellText({ allow: 200 })).toBe('允许');
    expect(cellText({ deny: 403 })).toBe('不允许');
    expect(cellText({ own: { allow: 200, deny: 403 } })).toBe('只限负责的空间');
    // Spec 048: a request that succeeds with nothing visible.
    expect(cellText({ empty: 200 })).toBe('不允许（200，空列表）');
  });

  it('REQ-CH-009 平台管理员在租户接口上的允许格标明只限所属租户（规格 045 安全审查 L4）', () => {
    // Spec 048: the platform role never implies a tenant role — every other tenant interface is refused or empty for it.
    for (const id of ['members', 'spaces', 'models', 'retention', 'kernels', 'instances', 'personal-settings']) {
      expect(PERMISSION_MATRIX.find((r) => r.id === id)?.cells.platform_admin, id).toEqual({ deny: 403 });
    }
    expect(PERMISSION_MATRIX.find((r) => r.id === 'grants')?.cells.platform_admin).toEqual({ empty: 200 });
    const homeOnly = PERMISSION_MATRIX.filter((r) => r.platformAdminHomeTenantOnly === true).map((r) => r.id).toSorted();
    // Spec 048 (D6): audit search and the audit archive are the only tenant interfaces the platform role is granted.
    expect(homeOnly).toEqual(['audit', 'audit-archive']);
    renderWith(<PermissionsPage />);
    const rows = within(screen.getByTestId('permissions-table')).getAllByRole('row').slice(1);
    PERMISSION_MATRIX.forEach((row, i) => {
      const cell = within(rows[i]!).getAllByRole('cell')[2]!.textContent;
      expect(cell).toBe(row.platformAdminHomeTenantOnly === true ? '允许（只限所属租户）' : cellText(row.cells.platform_admin));
    });
  });
});
