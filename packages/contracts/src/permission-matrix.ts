// Spec 045 design 2.7 (AC2, security L9): the hand-written permission expectation table shown on the console's
// "权限说明" page and asserted cell by cell against the server with exact status codes
// (apps/server/test/permission-matrix.isolation.test.ts). It is a description, not a source of authorisation: when it
// disagrees with the server, the server's authorisation decides and the table is corrected. Not generated.

export type MatrixRole = 'platform_admin' | 'tenant_admin' | 'space_owner' | 'member' | 'auditor';
export const MATRIX_ROLES: readonly MatrixRole[] = ['platform_admin', 'tenant_admin', 'space_owner', 'member', 'auditor'];
export const MATRIX_ROLE_LABELS: Readonly<Record<MatrixRole, string>> = {
  platform_admin: '平台管理员',
  tenant_admin: '租户管理员',
  space_owner: '空间负责人',
  member: '成员',
  auditor: '审计员',
};

/**
 * `allow`: the exact success status; `deny`: the exact refusal; `own`: allowed only for the caller's own space;
 * `empty` (spec 048): the request succeeds but nothing is visible to the caller (an empty list).
 */
export type MatrixCell = { allow: number } | { deny: 403 | 404 } | { own: { allow: number; deny: 403 | 404 } } | { empty: 200 };

export interface PermissionRow {
  id: string;
  /** 能力（中文）. */
  capability: string;
  area: '成员与权限' | '插件' | '市场' | '数据插件' | '实例' | '审计' | '其他' | '平台';
  /** A representative operation (the isolation test builds a synthetic request for it). */
  operation: { method: 'GET'; path: string; operationId: string };
  cells: Readonly<Record<MatrixRole, MatrixCell>>;
  /**
   * The tenant interfaces the platform role itself is granted — only audit search and the audit archive (`audit.read`,
   * spec 048 D6; ADR-0023 / spec 018 separation of duties); they hold in the admin's own tenant only. Every other
   * tenant interface is refused to the platform role (spec 048).
   */
  platformAdminHomeTenantOnly?: true;
}

const deny403 = { deny: 403 } as const;
const ok200 = { allow: 200 } as const;
const empty200 = { empty: 200 } as const;
/** Platform admins in the table are platform admins without tenant roles (an operator account). */
const only = (role: MatrixRole): Record<MatrixRole, MatrixCell> => ({ platform_admin: deny403, tenant_admin: deny403, space_owner: deny403, member: deny403, auditor: deny403, [role]: ok200 });

export const PERMISSION_MATRIX: readonly PermissionRow[] = [
  // Spec 048: the tenant governance pages (a platform role never implies a tenant role).
  {
    id: 'members', capability: '查看与管理成员、租户角色', area: '成员与权限',
    operation: { method: 'GET', path: '/api/admin/members', operationId: 'listMembers' },
    cells: { ...only('tenant_admin'), auditor: ok200 },
  },
  {
    id: 'spaces', capability: '查看全部空间、新建与停用空间', area: '成员与权限',
    operation: { method: 'GET', path: '/api/admin/spaces', operationId: 'listSpaces' },
    cells: only('tenant_admin'),
  },
  {
    id: 'grants', capability: '管理访问授权（管理视图）', area: '成员与权限',
    operation: { method: 'GET', path: '/api/space-grants?view=managed', operationId: 'listSpaceGrants' },
    cells: { platform_admin: empty200, tenant_admin: ok200, space_owner: ok200, member: empty200, auditor: empty200 },
  },
  {
    id: 'installs-list', capability: '查看租户安装列表（已安装插件）', area: '插件',
    operation: { method: 'GET', path: '/api/admin/market/installs', operationId: 'listTenantInstalls' },
    cells: { ...only('tenant_admin'), space_owner: ok200 },
  },
  {
    id: 'tenant-review-queue', capability: '审核租户市场版本（市场审核队列）', area: '市场',
    operation: { method: 'GET', path: '/api/admin/market/versions', operationId: 'listTenantMarketVersions' },
    cells: only('tenant_admin'),
  },
  {
    id: 'platform-openings', capability: '开放平台市场条目', area: '市场',
    operation: { method: 'GET', path: '/api/admin/market/platform-entries', operationId: 'listPlatformEntriesForTenant' },
    cells: only('tenant_admin'),
  },
  {
    id: 'platform-review-queue', capability: '审核平台市场版本', area: '平台',
    operation: { method: 'GET', path: '/api/platform/market/versions', operationId: 'listPlatformMarketVersions' },
    cells: only('platform_admin'),
  },
  {
    id: 'package-decisions', capability: '包决定（构建批准、豁免、漏洞接受）', area: '平台',
    operation: { method: 'GET', path: '/api/platform/market/package-decisions', operationId: 'listPackageDecisions' },
    cells: only('platform_admin'),
  },
  {
    id: 'allowlist', capability: '维护数据源允许清单', area: '平台',
    operation: { method: 'GET', path: '/api/platform/data-allowlists?tenantId={tenantId}', operationId: 'listDataAllowlist' },
    cells: only('platform_admin'),
  },
  {
    id: 'tenants', capability: '开通与查看租户', area: '平台',
    operation: { method: 'GET', path: '/api/admin/tenants', operationId: 'listTenants' },
    cells: only('platform_admin'),
  },
  {
    id: 'data-plugins', capability: '管理数据插件（确认、绑定、上限）', area: '数据插件',
    operation: { method: 'GET', path: '/api/admin/data-plugins', operationId: 'listDataPlugins' },
    cells: only('tenant_admin'),
  },
  {
    id: 'space-data-plugins', capability: '收窄本空间的数据插件角色', area: '数据插件',
    operation: { method: 'GET', path: '/api/admin/spaces/{spaceId}/data-plugins', operationId: 'listSpaceDataPlugins' },
    cells: { ...only('tenant_admin'), space_owner: { own: { allow: 200, deny: 403 } } },
  },
  {
    id: 'instances', capability: '查看与停止个人实例', area: '实例',
    operation: { method: 'GET', path: '/api/admin/instances', operationId: 'listInstances' },
    cells: only('tenant_admin'),
  },
  {
    id: 'personal-settings', capability: '个人实例名额与设置', area: '实例',
    operation: { method: 'GET', path: '/api/admin/tenant/personal-instances', operationId: 'getTenantPersonalSettings' },
    cells: only('tenant_admin'),
  },
  {
    id: 'kernels', capability: '查看可选内核版本（空间内核版本）', area: '实例',
    operation: { method: 'GET', path: '/api/admin/kernels', operationId: 'listKernels' },
    cells: only('tenant_admin'),
  },
  {
    id: 'audit', capability: '检索审计（按类别筛选）', area: '审计',
    operation: { method: 'GET', path: '/api/admin/audit?category=market', operationId: 'searchAudit' },
    cells: { ...only('auditor'), platform_admin: ok200 },
    platformAdminHomeTenantOnly: true,
  },
  {
    id: 'audit-archive', capability: '审计归档状态', area: '审计',
    operation: { method: 'GET', path: '/api/admin/audit/archive', operationId: 'getAuditArchive' },
    cells: { ...only('auditor'), platform_admin: ok200 },
    platformAdminHomeTenantOnly: true,
  },
  // Spec 056 package A: the governance overview (read-only).
  {
    id: 'access-policy', capability: '查看数据权限策略（用途 × 级别）', area: '成员与权限',
    operation: { method: 'GET', path: '/api/admin/access-policy', operationId: 'getAccessPolicy' },
    cells: { ...only('tenant_admin'), space_owner: ok200, auditor: ok200 },
  },
  {
    id: 'plugin-permissions', capability: '查看空间的插件权限矩阵', area: '插件',
    operation: { method: 'GET', path: '/api/admin/plugin-permissions?spaceId={spaceId}', operationId: 'getPluginPermissions' },
    cells: { ...only('tenant_admin'), space_owner: { own: { allow: 200, deny: 403 } } },
  },
  {
    id: 'approvals-overview', capability: '审批与人工确认总览（只含元数据）', area: '其他',
    operation: { method: 'GET', path: '/api/admin/approvals', operationId: 'listApprovalsOverview' },
    cells: { ...only('tenant_admin'), space_owner: ok200 },
  },
  {
    id: 'runtime', capability: '运行时与内核版本（能力、各空间版本）', area: '实例',
    operation: { method: 'GET', path: '/api/admin/runtime', operationId: 'getRuntimeOverview' },
    cells: { ...only('tenant_admin'), space_owner: ok200 },
  },
  // Spec 056 package B: the knowledge base.
  {
    id: 'knowledge', capability: '管理空间知识库（入库、版本、检索试用）', area: '其他',
    operation: { method: 'GET', path: '/api/admin/spaces/{spaceId}/kb/documents', operationId: 'listKbDocuments' },
    cells: { ...only('tenant_admin'), space_owner: { own: { allow: 200, deny: 404 } } },
  },
  // Spec 056 package C: memory management.
  {
    id: 'memory-summary', capability: '记忆管理（待确认数与成员条目数）', area: '其他',
    operation: { method: 'GET', path: '/api/admin/memory/summary', operationId: 'getMemorySummary' },
    cells: { ...only('tenant_admin'), space_owner: ok200 },
  },
  // Spec 056 package D: evaluation and feedback, the artifact center.
  {
    id: 'evaluation', capability: '评测集与点评', area: '其他',
    operation: { method: 'GET', path: '/api/admin/feedback', operationId: 'listFeedbackReview' },
    cells: { ...only('tenant_admin'), space_owner: ok200 },
  },
  {
    id: 'artifacts', capability: '产物审核', area: '其他',
    operation: { method: 'GET', path: '/api/admin/artifacts', operationId: 'listArtifactReviews' },
    cells: { ...only('tenant_admin'), space_owner: ok200 },
  },
  {
    id: 'models', capability: '模型目录与出域开关', area: '其他',
    operation: { method: 'GET', path: '/api/admin/models', operationId: 'listModels' },
    cells: { ...only('tenant_admin'), space_owner: ok200 },
  },
  {
    id: 'retention', capability: '会话保留期', area: '其他',
    operation: { method: 'GET', path: '/api/admin/tenant/retention', operationId: 'getTenantRetention' },
    cells: { ...only('tenant_admin'), auditor: ok200 },
  },
];
