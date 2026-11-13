import { Empty, Layout, Menu } from 'antd';
import { useState } from 'react';
import type { Me } from '../api/client.ts';
import { consoleAccess } from '../api/admin.ts';
import { AuditPage } from './AuditPage.tsx';
import { InstancesPage } from './InstancesPage.tsx';
import { MembersPage } from './MembersPage.tsx';
import { ModelsPage } from './ModelsPage.tsx';
import { SpacesPage } from './SpacesPage.tsx';

type Page = 'members' | 'spaces' | 'models' | 'instances' | 'audit';

/** Spec 007 AC1: menu by role (display only — the server decides every request). Loaded lazily. */
export default function ConsoleApp({ me }: { me: Me }) {
  const access = consoleAccess(me);
  const items: { key: Page; label: string }[] = [
    ...(access.admin ? [{ key: 'members' as const, label: '成员' }] : []),
    ...(access.admin || access.ownedSpaces.length > 0 ? [{ key: 'spaces' as const, label: access.admin ? '空间' : '我负责的空间' }] : []),
    ...(access.admin || access.ownedSpaces.length > 0 ? [{ key: 'models' as const, label: '模型目录' }] : []),
    ...(access.admin ? [{ key: 'instances' as const, label: '内核实例' }] : []),
    ...(access.auditor ? [{ key: 'audit' as const, label: '审计' }] : []),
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
        {page === 'instances' ? <InstancesPage /> : null}
        {page === 'audit' ? <AuditPage /> : null}
      </Layout.Content>
    </Layout>
  );
}
