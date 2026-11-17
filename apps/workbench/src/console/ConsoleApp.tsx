import { useQuery } from '@tanstack/react-query';
import { Badge, Empty, Layout, Menu } from 'antd';
import { useState, type ReactNode } from 'react';
import { api, type Me } from '../api/client.ts';
import { consoleAccess } from '../api/admin.ts';
import { AuditPage } from './AuditPage.tsx';
import { BreakGlassPage } from './BreakGlassPage.tsx';
import { GrantsPage } from './GrantsPage.tsx';
import { InstancesPage } from './InstancesPage.tsx';
import { MembersPage } from './MembersPage.tsx';
import { ModelsPage } from './ModelsPage.tsx';
import { PresetsPage } from './PresetsPage.tsx';
import { PluginsPage } from './PluginsPage.tsx';
import { SpacesPage } from './SpacesPage.tsx';
import { TenantSettingsPage } from './TenantSettingsPage.tsx';

type Page = 'members' | 'spaces' | 'grants' | 'models' | 'presets' | 'plugins' | 'instances' | 'tenant' | 'audit' | 'break-glass';

/** Spec 007 AC1: menu by role (display only — the server decides every request). Loaded lazily. */
export default function ConsoleApp({ me }: { me: Me }) {
  const access = consoleAccess(me);
  // Spec 017 AC16: break-glass reviews are for tenant auditors; owners see their spaces' records read-only.
  const reviewer = me.member.tenantRoles.includes('auditor');
  const owner = access.ownedSpaces.length > 0;
  const pending = useQuery({ queryKey: ['break-glass', 'pending'], queryFn: () => api.breakGlassList('pending'), enabled: reviewer });
  const overdue = (pending.data ?? []).filter((r) => r.overdue).length;
  const items: { key: Page; label: ReactNode }[] = [
    ...(access.admin ? [{ key: 'members' as const, label: '成员' }] : []),
    ...(access.admin || owner ? [{ key: 'spaces' as const, label: access.admin ? '空间' : '我负责的空间' }] : []),
    ...(access.admin || owner ? [{ key: 'grants' as const, label: '访问授权' }] : []),
    ...(access.admin || owner ? [{ key: 'models' as const, label: '模型目录' }] : []),
    // Spec 036: review and retire agents (presets).
    ...(access.admin || owner ? [{ key: 'presets' as const, label: 'Agent 审核' }] : []),
    ...(access.admin || owner ? [{ key: 'plugins' as const, label: '插件' }] : []),
    ...(access.admin ? [{ key: 'instances' as const, label: '内核实例' }] : []),
    ...(access.admin ? [{ key: 'tenant' as const, label: '租户设置' }] : []),
    ...(access.auditor ? [{ key: 'audit' as const, label: '审计' }] : []),
    ...(reviewer || owner
      ? [
          {
            key: 'break-glass' as const,
            label: (
              <Badge count={overdue} size="small" offset={[10, 0]} data-testid="break-glass-menu-count">
                紧急访问
              </Badge>
            ),
          },
        ]
      : []),
  ];
  const fromHash = location.hash.replace(/^#\/console\/?/, '') as Page;
  const [page, setPage] = useState<Page | undefined>(items.some((i) => i.key === fromHash) ? fromHash : items[0]?.key);
  const go = (p: Page) => {
    setPage(p);
    history.replaceState(null, '', `#/console/${p}`);
  };
  if (items.length === 0) return <Empty description="您没有管理权限" />;
  return (
    <Layout style={{ height: '100%' }}>
      <Layout.Sider width={180} style={{ borderRight: '1px solid var(--rule)' }}>
        <Menu mode="inline" selectedKeys={page ? [page] : []} items={items} onClick={(e) => go(e.key as Page)} aria-label="管理菜单" />
      </Layout.Sider>
      <Layout.Content style={{ padding: 16, overflow: 'auto' }} data-testid="console-page">
        {page === 'members' ? <MembersPage selfId={me.member.id} /> : null}
        {page === 'spaces' ? <SpacesPage isAdmin={access.admin} ownedSpaces={access.ownedSpaces} /> : null}
        {page === 'models' ? <ModelsPage canManage={access.admin} tenantId={me.tenantId} /> : null}
        {page === 'presets' ? <PresetsPage isAdmin={access.admin} ownedSpaces={access.ownedSpaces} /> : null}
        {page === 'plugins' ? <PluginsPage isAdmin={access.admin} ownedSpaces={access.ownedSpaces} /> : null}
        {page === 'instances' ? <InstancesPage /> : null}
        {page === 'tenant' ? <TenantSettingsPage canEdit={access.retentionEditor} /> : null}
        {page === 'audit' ? <AuditPage canExport={access.exporter} showRetention={access.retentionReader} /> : null}
        {page === 'grants' ? <GrantsPage /> : null}
        {page === 'break-glass' ? <BreakGlassPage canReview={reviewer} /> : null}
      </Layout.Content>
    </Layout>
  );
}
