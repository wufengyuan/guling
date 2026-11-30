import { useQuery } from '@tanstack/react-query';
import { Badge, Empty, Layout, Menu, Result } from 'antd';
import { useEffect, useState, type ReactNode } from 'react';
import { api, type Me } from '../api/client.ts';
import { consoleAccess } from '../api/admin.ts';
import { consoleApi } from '../api/admin-console.ts';
import { AuditPage } from './AuditPage.tsx';
import { BreakGlassPage } from './BreakGlassPage.tsx';
import { GrantsPage } from './GrantsPage.tsx';
import { InstancesPage } from './InstancesPage.tsx';
import { MembersPage } from './MembersPage.tsx';
import { OrgPage } from './OrgPage.tsx';
import { ModelsPage } from './ModelsPage.tsx';
import { PermissionsPage } from './PermissionsPage.tsx';
import { PresetsPage } from './PresetsPage.tsx';
import { PluginsPage } from './PluginsPage.tsx';
import { SpacesPage } from './SpacesPage.tsx';
import { TenantSettingsPage } from './TenantSettingsPage.tsx';
import { DataPluginDetail } from './data/DataPluginDetail.tsx';
import { DataPluginsPage } from './data/DataPluginsPage.tsx';
import { DataSourcesPage } from './data/DataSourcesPage.tsx';
import { SpaceDataPlugins } from './data/SpaceDataPlugins.tsx';
import { InstallsPage } from './installs/InstallsPage.tsx';
import { PlatformOpenings } from './market/PlatformOpenings.tsx';
import { ReviewPage } from './market/ReviewPage.tsx';
import { ReviewQueue } from './market/ReviewQueue.tsx';
import { OverviewPage } from './OverviewPage.tsx';
import { KnowledgePage } from './knowledge/KnowledgePage.tsx';
import { MemoryPage } from './memory/MemoryPage.tsx';
import { EvaluationPage } from './evaluation/EvaluationPage.tsx';
import { ArtifactsPage } from './artifacts/ArtifactsPage.tsx';
import { ApprovalsPage } from './governance/ApprovalsPage.tsx';
import { DataPolicyPage } from './governance/DataPolicyPage.tsx';
import { PluginPermissionsPage } from './governance/PluginPermissionsPage.tsx';
import { RuntimePage } from './governance/RuntimePage.tsx';
import { PackageDecisionsPage } from './platform/PackageDecisionsPage.tsx';
import { AllowlistPage, DataRunnersPage, FallbackReviews, RevocationRequestsPage, TenantsPage } from './platform/pages.tsx';
import { consoleHash, parseConsoleHash, type ConsolePage, type ConsoleRoute } from './route.ts';

type Item = { key: ConsolePage; label: ReactNode };
type Group = { key: string; label: string; children: Item[] };

const count = (n: number | undefined, label: string, testId: string) => (
  <Badge count={n ?? 0} size="small" offset={[10, 0]} data-testid={testId}>
    {label}
  </Badge>
);

/**
 * Spec 007 AC1 / spec 045 AC1: grouped menu by role (display only — the server decides every request), sub-routes
 * validated by `route.ts`, refresh stays on the same view, and a route the caller may not use shows a message without
 * requesting that page's data.
 */
export default function ConsoleApp({ me }: { me: Me }) {
  const access = consoleAccess(me);
  // Spec 017 AC16: break-glass reviews are for tenant auditors; owners see their spaces' records read-only.
  const reviewer = me.member.tenantRoles.includes('auditor');
  const owner = access.ownedSpaces.length > 0;
  const pending = useQuery({ queryKey: ['break-glass', 'pending'], queryFn: () => api.breakGlassList('pending'), enabled: reviewer });
  const overdue = (pending.data ?? []).filter((r) => r.overdue).length;
  // Menu badges (spec 045 AC1): assigned pending reviews, assigned fallback reviews, open package decisions, revocation requests.
  const myReviews = useQuery({ queryKey: ['console', 'versions', 'tenant', 'pending-review'], queryFn: () => consoleApi.versions('tenant', 'pending-review'), enabled: access.tenantAdmin, retry: false });
  const fallback = useQuery({ queryKey: ['console', 'fallback'], queryFn: consoleApi.fallbackReviews, enabled: access.platform, retry: false });
  const requests = useQuery({ queryKey: ['console', 'package-requests'], queryFn: consoleApi.packageRequests, enabled: access.platform, retry: false });
  const decisions = useQuery({ queryKey: ['console', 'package-decisions'], queryFn: consoleApi.packageDecisions, enabled: access.platform, retry: false });
  const revocations = useQuery({ queryKey: ['console', 'revocation-requests'], queryFn: consoleApi.revocationRequests, enabled: access.platform, retry: false });
  const mine = (myReviews.data ?? []).filter((v) => v.reviewerId === me.member.id && v.state === 'pending-review').length;
  const awaiting = (decisions.data ?? []).filter((d) => d.status === 'awaiting-confirmation').length;

  const managed = access.tenantAdmin || owner;
  // Spec 056: one console, the menu grouped by the control plane's modules (display only — the server decides every request).
  const groups: Group[] = [
    { key: 'g-overview', label: '总览', children: managed || access.auditor ? [{ key: 'overview' as const, label: '控制面总览' }] : [] },
    {
      key: 'g-members', label: '组织 · 空间 · 成员', children: [
        // Spec 048: the tenant governance pages follow the tenant admin ROLE (a platform role never implies it).
        // Spec 057 P0: the org structure (tenant admins edit, auditors read).
        ...(access.tenantAdmin || access.auditor ? [{ key: 'org' as const, label: '组织架构' }] : []),
        ...(access.tenantAdmin ? [{ key: 'members' as const, label: '成员' }] : []),
        ...(managed ? [{ key: 'spaces' as const, label: access.tenantAdmin ? '空间' : '我负责的空间' }] : []),
        ...(managed || access.auditor || access.platform ? [{ key: 'permissions' as const, label: '权限说明' }] : []),
      ],
    },
    {
      key: 'g-access', label: '数据与插件权限', children: [
        ...(managed || access.auditor ? [{ key: 'data-policy' as const, label: '数据权限策略' }] : []),
        ...(managed ? [{ key: 'grants' as const, label: '访问授权' }] : []),
        ...(managed ? [{ key: 'plugin-permissions' as const, label: '插件权限' }] : []),
        ...(owner ? [{ key: 'space-data-plugins' as const, label: '空间数据插件' }] : []),
      ],
    },
    {
      key: 'g-plugins', label: '插件 · 连接器注册', children: [
        ...(access.tenantAdmin ? [{ key: 'market-review' as const, label: count(mine, '市场审核', 'menu-count-review') }] : []),
        ...(managed ? [{ key: 'installs' as const, label: '已安装插件' }] : []),
        ...(access.tenantAdmin ? [{ key: 'platform-openings' as const, label: '平台市场开放' }] : []),
        ...(managed ? [{ key: 'plugins' as const, label: '连接器插件' }] : []),
        ...(access.tenantAdmin ? [{ key: 'data-plugins' as const, label: '数据插件' }, { key: 'data-sources' as const, label: '数据源' }] : []),
      ],
    },
    { key: 'g-models', label: '模型', children: managed ? [{ key: 'models' as const, label: '模型目录' }] : [] },
    {
      // Spec 056 packages B (knowledge base) and C (memory).
      key: 'g-knowledge', label: '知识与记忆', children: managed ? [{ key: 'knowledge' as const, label: '知识库' }, { key: 'memory' as const, label: '记忆管理' }] : [],
    },
    {
      key: 'g-quality', label: 'Agent 与质量', children: [
        // Spec 036: review and retire agents (presets).
        ...(managed ? [{ key: 'presets' as const, label: 'Agent 审核' }] : []),
        // Spec 056 package D: evaluation and feedback, the artifact center.
        ...(managed ? [{ key: 'evaluation' as const, label: '评测与反馈' }, { key: 'artifacts' as const, label: '产物中心' }] : []),
      ],
    },
    {
      key: 'g-runtime', label: '审批与运行', children: [
        ...(managed ? [{ key: 'approvals' as const, label: '审批与人工确认' }] : []),
        ...(reviewer || owner ? [{ key: 'break-glass' as const, label: count(overdue, '紧急访问', 'break-glass-menu-count') }] : []),
        ...(managed ? [{ key: 'runtime' as const, label: '运行时与版本' }] : []),
        ...(access.tenantAdmin ? [{ key: 'instances' as const, label: '个人实例与名额' }] : []),
      ],
    },
    {
      key: 'g-other', label: '其他', children: [
        ...(access.tenantAdmin ? [{ key: 'tenant' as const, label: '租户设置' }] : []),
        ...(access.auditReader ? [{ key: 'audit' as const, label: '审计' }] : []),
      ],
    },
    {
      key: 'g-platform', label: '平台', children: access.platform
        ? [
            { key: 'tenants' as const, label: '租户' },
            { key: 'platform-review' as const, label: '平台市场审核' },
            { key: 'fallback-reviews' as const, label: count(fallback.data?.filter((v) => v.state === 'pending-review').length, '兜底审核', 'menu-count-fallback') },
            { key: 'package-decisions' as const, label: count((requests.data?.length ?? 0) + awaiting, '包决定', 'menu-count-decisions') },
            { key: 'revocation-requests' as const, label: count(revocations.data?.filter((r) => r.resolvedAt === null).length, '撤回请求', 'menu-count-revocations') },
            { key: 'allowlist' as const, label: '数据源允许清单' },
            { key: 'data-runners' as const, label: '数据插件运行器' },
          ]
        : [],
    },
  ].filter((g) => g.children.length > 0);
  const allowed = new Set<ConsolePage>(groups.flatMap((g) => g.children.map((c) => c.key)));

  const [route, setRoute] = useState<ConsoleRoute>(() => parseConsoleHash(location.hash));
  useEffect(() => {
    const onHash = () => setRoute(parseConsoleHash(location.hash));
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);
  const navigate = (r: Exclude<ConsoleRoute, { kind: 'not-found' } | { kind: 'default' }>) => {
    history.pushState(null, '', consoleHash(r));
    setRoute(r);
  };
  const go = (p: ConsolePage) => navigate({ kind: 'page', page: p });

  if (groups.length === 0) return <Empty description="您没有管理权限" />;
  // Spec 048: a member with only the platform role (no tenant role, no owned space) lands on 平台 › 租户.
  // Spec 056: tenant admins, space owners and auditors land on 控制面总览.
  const first = access.platform && !access.tenantAdmin && !owner && !access.auditor ? 'tenants' : groups[0]!.children[0]!.key;
  const current: ConsoleRoute = route.kind === 'default' ? { kind: 'page', page: first } : route;
  const permitted =
    current.kind === 'page' ? allowed.has(current.page)
    : current.kind === 'review' ? (current.source === 'tenant' ? access.tenantAdmin : access.platform)
    : current.kind === 'data-plugin' ? access.tenantAdmin
    : false;
  const selected = current.kind === 'page' ? current.page : current.kind === 'review' ? (current.source === 'tenant' ? 'market-review' : current.source === 'platform' ? 'platform-review' : 'fallback-reviews') : current.kind === 'data-plugin' ? 'data-plugins' : undefined;
  const openReview = (source: 'tenant' | 'platform' | 'fallback', versionId: string) => navigate({ kind: 'review', source, versionId });

  let content: ReactNode;
  if (current.kind === 'not-found') content = <Result status="404" title="页面不存在" />;
  else if (!permitted) content = <Result status="403" title="您没有该页面的权限" />;
  else if (current.kind === 'review') content = <ReviewPage source={current.source} versionId={current.versionId} me={me} access={access} onOpen={openReview} />;
  else if (current.kind === 'data-plugin') content = <DataPluginDetail installId={current.installId} />;
  else {
    const p = current.page;
    content = (
      <>
        {p === 'overview' ? <OverviewPage access={access} allowed={allowed} onOpen={go} /> : null}
        {p === 'data-policy' ? <DataPolicyPage showGrants={managed} /> : null}
        {p === 'plugin-permissions' ? <PluginPermissionsPage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'approvals' ? <ApprovalsPage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} canSeeBreakGlass={reviewer || owner} canReviewBreakGlass={reviewer} /> : null}
        {p === 'runtime' ? <RuntimePage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'knowledge' ? <KnowledgePage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'memory' ? <MemoryPage tenantId={me.tenantId} isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'evaluation' ? <EvaluationPage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'artifacts' ? <ArtifactsPage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'members' ? <MembersPage selfId={me.member.id} /> : null}
        {p === 'org' ? <OrgPage canEdit={access.tenantAdmin} /> : null}
        {p === 'spaces' ? <SpacesPage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'grants' ? <GrantsPage /> : null}
        {p === 'permissions' ? <PermissionsPage /> : null}
        {p === 'market-review' ? <ReviewQueue source="tenant" me={me} onOpen={openReview} /> : null}
        {p === 'installs' ? <InstallsPage me={me} access={access} /> : null}
        {p === 'platform-openings' ? <PlatformOpenings /> : null}
        {p === 'plugins' ? <PluginsPage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'data-plugins' ? <DataPluginsPage onOpen={(installId) => navigate({ kind: 'data-plugin', installId })} /> : null}
        {p === 'data-sources' ? <DataSourcesPage /> : null}
        {p === 'space-data-plugins' ? <SpaceDataPlugins spaces={access.ownedSpaces} /> : null}
        {p === 'instances' ? <InstancesPage /> : null}
        {p === 'models' ? <ModelsPage canManage={access.tenantAdmin} tenantId={me.tenantId} /> : null}
        {p === 'presets' ? <PresetsPage isAdmin={access.tenantAdmin} ownedSpaces={access.ownedSpaces} /> : null}
        {p === 'tenant' ? <TenantSettingsPage canEdit={access.retentionEditor} /> : null}
        {p === 'audit' ? <AuditPage canExport={access.exporter} showRetention={access.retentionReader} /> : null}
        {p === 'break-glass' ? <BreakGlassPage canReview={reviewer} /> : null}
        {p === 'tenants' ? <TenantsPage /> : null}
        {p === 'platform-review' ? <ReviewQueue source="platform" me={me} onOpen={openReview} /> : null}
        {p === 'fallback-reviews' ? <FallbackReviews onOpen={openReview} /> : null}
        {p === 'package-decisions' ? <PackageDecisionsPage me={me} /> : null}
        {p === 'revocation-requests' ? <RevocationRequestsPage /> : null}
        {p === 'allowlist' ? <AllowlistPage /> : null}
        {p === 'data-runners' ? <DataRunnersPage /> : null}
      </>
    );
  }
  return (
    <Layout style={{ height: '100%' }}>
      <Layout.Sider width={200} style={{ borderRight: '1px solid var(--rule)', overflow: 'auto' }}>
        <Menu
          mode="inline"
          selectedKeys={selected ? [selected] : []}
          items={groups.map((g) => ({ type: 'group' as const, key: g.key, label: g.label, children: g.children }))}
          onClick={(e) => go(e.key as ConsolePage)}
          aria-label="管理菜单"
        />
      </Layout.Sider>
      <Layout.Content style={{ padding: 16, overflow: 'auto' }} data-testid="console-page">
        {content}
      </Layout.Content>
    </Layout>
  );
}
