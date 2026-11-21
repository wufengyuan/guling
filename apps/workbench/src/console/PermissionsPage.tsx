import { Alert, Table, Typography } from 'antd';
import { MATRIX_ROLES, MATRIX_ROLE_LABELS, PERMISSION_MATRIX, type MatrixCell, type MatrixRole, type PermissionRow } from '@guling/contracts';

/**
 * A cell in words: allowed, refused, refused with an empty list, or only for the caller's own space (the exact status
 * codes are in the table's source). A platform admin's allowed cell on a tenant interface (audit search and archive
 * only, spec 048 D6) says it holds in the admin's own tenant only.
 */
export function cellText(c: MatrixCell, role?: MatrixRole, row?: Pick<PermissionRow, 'platformAdminHomeTenantOnly'>): string {
  if ('allow' in c) return role === 'platform_admin' && row?.platformAdminHomeTenantOnly === true ? '允许（只限所属租户）' : '允许';
  if ('deny' in c) return '不允许';
  // Spec 048: the request succeeds but nothing is visible (e.g. the managed grant view of a platform admin).
  if ('empty' in c) return '不允许（200，空列表）';
  return '只限负责的空间';
}

/**
 * Spec 045 AC2: the read-only permission table. Its content is the constant expectation table the server's isolation test
 * asserts cell by cell (design 2.7); the console only displays it.
 */
export function PermissionsPage() {
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">
        权限说明
      </Typography.Title>
      <Alert type="info" showIcon title="界面只是显示，每个请求都由服务端判定" style={{ marginBottom: 12 }} />
      <Table<PermissionRow>
        rowKey="id"
        size="small"
        pagination={false}
        dataSource={[...PERMISSION_MATRIX]}
        data-testid="permissions-table"
        columns={[
          { title: '范围', dataIndex: 'area', width: 90 },
          { title: '能力', dataIndex: 'capability' },
          ...MATRIX_ROLES.map((role) => ({ title: MATRIX_ROLE_LABELS[role], key: role, render: (_: unknown, r: PermissionRow) => cellText(r.cells[role], role, r) })),
        ]}
      />
    </div>
  );
}
