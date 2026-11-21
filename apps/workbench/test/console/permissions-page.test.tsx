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
  });

  it('REQ-CH-009 平台管理员在租户接口上的允许格标明只限所属租户（规格 045 安全审查 L4）', () => {
    const homeOnly = PERMISSION_MATRIX.filter((r) => r.platformAdminHomeTenantOnly === true).map((r) => r.id).toSorted();
    expect(homeOnly).toEqual(['audit', 'instances', 'personal-settings']);
    renderWith(<PermissionsPage />);
    const rows = within(screen.getByTestId('permissions-table')).getAllByRole('row').slice(1);
    PERMISSION_MATRIX.forEach((row, i) => {
      const cell = within(rows[i]!).getAllByRole('cell')[2]!.textContent;
      expect(cell).toBe(row.platformAdminHomeTenantOnly === true ? '允许（只限所属租户）' : cellText(row.cells.platform_admin));
    });
  });
});
