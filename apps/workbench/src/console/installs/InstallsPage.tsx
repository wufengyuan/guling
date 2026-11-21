import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Input, Modal, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { useState } from 'react';
import { admin } from '../../api/admin.ts';
import { consoleApi, type SpaceDisable, type TenantInstall } from '../../api/admin-console.ts';
import type { Me } from '../../api/client.ts';
import { market, type InstallImpact } from '../../api/market.ts';
import { formatDateTime } from '../../components/time.ts';
import { displayText } from '../../text/invisible.ts';
import { INSTALL_STATE_TEXT, codeText } from '../codes.ts';
import { attemptOk } from '../shared.tsx';

type Access = { tenantAdmin: boolean; ownedSpaces: { id: string; name: string }[] };
type Pending = { title: string; impact: InstallImpact; run: () => Promise<unknown> };

/** The impact of a previewed change in words (spec 042's preview: "影响 N 个实例", history only readable). */
export function impactText(i: InstallImpact): string {
  const n = (i as { instances?: number }).instances;
  return [n === undefined ? undefined : `影响 ${n} 个实例`, i.executable ? '历史会话将只能查看、不能继续' : undefined, i.rebuildOnNextStart ? '下次启动时重建实例' : undefined].filter(Boolean).join('；') || '不影响运行中的实例';
}

/**
 * Spec 045 AC10: every install of the tenant by scope (member installs read-only), the space disables, update / uninstall /
 * disable in a space and undo, each previewed first (a preview without `dryRun: true` stops with an error).
 */
export function InstallsPage({ access }: { me: Me; access: Access }) {
  const qc = useQueryClient();
  const [spaceId, setSpaceId] = useState<string>();
  const [packageName, setPackageName] = useState<string>();
  const [pending, setPending] = useState<Pending>();
  const [chooseVersion, setChooseVersion] = useState<TenantInstall>();
  const [disableFor, setDisableFor] = useState<TenantInstall>();
  const [disableSpace, setDisableSpace] = useState<string>();
  const filter = { ...(spaceId ? { spaceId } : {}), ...(packageName ? { packageName } : {}) };
  const installs = useInfiniteQuery({
    queryKey: ['console', 'installs', 'installs', filter], initialPageParam: undefined as string | undefined, retry: false,
    queryFn: ({ pageParam }) => consoleApi.installs({ list: 'installs', ...filter, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const disables = useInfiniteQuery({
    queryKey: ['console', 'installs', 'disables', filter], initialPageParam: undefined as string | undefined, retry: false,
    queryFn: ({ pageParam }) => consoleApi.installs({ list: 'disables', ...filter, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console', 'installs'] });
  const previewThen = async (title: string, preview: () => Promise<InstallImpact>, run: () => Promise<unknown>) => {
    try {
      setPending({ title, impact: await preview(), run });
    } catch (e) {
      await attemptOk(() => Promise.reject(e));
    }
  };
  const rows = installs.data?.pages.flatMap((p) => p.installs) ?? [];
  const dRows = disables.data?.pages.flatMap((p) => p.disables) ?? [];
  // Tenant admins manage every space; space owners their own.
  const allSpaces = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: access.tenantAdmin, retry: false });
  const spaceOptions = (access.tenantAdmin ? (allSpaces.data ?? []) : access.ownedSpaces).map((s) => ({ value: s.id, label: displayText(s.name, 40) }));
  const error = (q: typeof installs) => (q.isError ? <Alert type="error" showIcon title={q.error instanceof Error ? q.error.message : '读取失败'} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} data-testid="installs-error" /> : null);
  const installTable = (scope: 'tenant' | 'space' | 'member') => (
    <Table<TenantInstall> rowKey="installId" size="small" pagination={false} loading={installs.isLoading} dataSource={rows.filter((r) => r.scope === scope)} data-testid={`installs-${scope}`}
      columns={[
        { title: '插件', render: (_: unknown, r: TenantInstall) => <>{r.title === null ? <span className="gl-mono">{r.packageName}</span> : displayText(r.title, 60)}{r.kind === 'data' ? <Tag style={{ marginLeft: 4 }}>数据插件</Tag> : null}</> },
        { title: '根包名', dataIndex: 'packageName', render: (n: string) => <span className="gl-mono">{n}</span> },
        { title: '来源', render: (_: unknown, r: TenantInstall) => (r.source === 'platform' ? '平台' : '本单位') },
        { title: '版本', dataIndex: 'version' },
        { title: '杂凑', render: (_: unknown, r: TenantInstall) => <span className="gl-mono">{r.sha256.slice(0, 12)}</span> },
        { title: '范围', render: (_: unknown, r: TenantInstall) => (r.scope === 'space' ? displayText(r.spaceName, 40) : r.scope === 'member' ? displayText(r.member?.displayName, 40) : '全租户') },
        { title: '安装者', render: (_: unknown, r: TenantInstall) => `${displayText(r.installedBy.displayName, 40)} · ${formatDateTime(r.installedAt)}` },
        { title: '状态', render: (_: unknown, r: TenantInstall) => <Tag color={r.state === 'active' ? 'green' : 'orange'}>{codeText(INSTALL_STATE_TEXT, r.state)}</Tag> },
        { title: '使用中的实例（约）', dataIndex: 'instancesInUse', render: (n: number) => <span data-testid="in-use">{n}</span> },
        {
          title: '操作',
          render: (_: unknown, r: TenantInstall) =>
            r.scope === 'member' ? (
              <Space>
                <Typography.Text type="secondary">只有成员本人可卸载</Typography.Text>
                <Button size="small" onClick={() => setDisableFor(r)}>在空间中禁用</Button>
              </Space>
            ) : r.canManage ? (
              <Space>
                <Button size="small" disabled={r.latestVersionId === null} onClick={() => setChooseVersion(r)} data-testid="install-update">更新{r.latestVersion ? `到 ${r.latestVersion}` : ''}</Button>
                <Button size="small" danger onClick={() => void previewThen('卸载', () => market.uninstallPreview(r.installId), () => market.uninstall(r.installId))} data-testid="install-remove">卸载</Button>
                <Button size="small" onClick={() => setDisableFor(r)} data-testid="install-disable">在空间中禁用</Button>
              </Space>
            ) : null,
        },
      ]} />
  );
  const more = (q: typeof installs) => (q.hasNextPage ? <Button size="small" onClick={() => void q.fetchNextPage()} loading={q.isFetchingNextPage}>加载更多</Button> : null);
  return (
    <div>
      <Space style={{ marginBottom: 12 }} wrap>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>已安装插件</Typography.Title>
        <Button href="#/plugins/discover">到插件市场安装</Button>
        <Select allowClear aria-label="按空间筛选" placeholder="按空间筛选" style={{ width: 180 }} value={spaceId} onChange={setSpaceId} options={spaceOptions} />
        <Input.Search aria-label="按根包名筛选" placeholder="根包名" allowClear onSearch={(v) => setPackageName(v.trim() === '' ? undefined : v.trim())} style={{ width: 220 }} />
      </Space>
      <Tabs
        items={[
          {
            key: 'installs', label: '安装',
            children: error(installs) ?? (
              <Space orientation="vertical" style={{ width: '100%' }}>
                <Typography.Title level={5}>租户</Typography.Title>
                {installTable('tenant')}
                <Typography.Title level={5}>空间</Typography.Title>
                {installTable('space')}
                {access.tenantAdmin ? <><Typography.Title level={5}>个人</Typography.Title>{installTable('member')}</> : null}
                {more(installs)}
              </Space>
            ),
          },
          {
            key: 'disables', label: '空间禁用',
            children: error(disables) ?? (
              <>
                <Table<SpaceDisable> rowKey="disableId" size="small" pagination={false} loading={disables.isLoading} dataSource={dRows} data-testid="installs-disables"
                  columns={[
                    { title: '空间', render: (_: unknown, d: SpaceDisable) => displayText(d.spaceName, 40) },
                    { title: '根包名', dataIndex: 'packageName', render: (n: string) => <span className="gl-mono">{n}</span> },
                    { title: '禁用者', render: (_: unknown, d: SpaceDisable) => `${displayText(d.disabledBy.displayName, 40)} · ${formatDateTime(d.disabledAt)}` },
                    { title: '操作', render: (_: unknown, d: SpaceDisable) => (d.canManage ? <Button size="small" onClick={() => void previewThen('撤销禁用', () => market.enablePreview(d.disableId), () => market.enable(d.disableId))} data-testid="disable-undo">撤销禁用</Button> : null) },
                  ]} />
                {more(disables)}
              </>
            ),
          },
        ]}
      />
      <Modal open={chooseVersion !== undefined} title="更新版本" okText="预览影响" onCancel={() => setChooseVersion(undefined)}
        onOk={() => { const r = chooseVersion!; setChooseVersion(undefined); void previewThen(`更新到 ${r.latestVersion ?? ''}`, () => market.updatePreview(r.installId, r.latestVersionId!), () => market.update(r.installId, r.latestVersionId!)); }}>
        <Typography.Paragraph>将 {chooseVersion?.packageName} 从 {chooseVersion?.version} 更新到 {chooseVersion?.latestVersion}（更新前先预览影响）。</Typography.Paragraph>
      </Modal>
      <Modal open={disableFor !== undefined} title="在空间中禁用" okText="预览影响" okButtonProps={{ disabled: (disableFor?.scope === 'space' ? disableFor.spaceId : disableSpace) == null }} onCancel={() => { setDisableFor(undefined); setDisableSpace(undefined); }}
        onOk={() => {
          const r = disableFor!;
          const sid = r.scope === 'space' ? r.spaceId! : disableSpace!;
          setDisableFor(undefined);
          setDisableSpace(undefined);
          const body = { scope: 'space' as const, spaceId: sid, packageName: r.packageName };
          void previewThen(`在空间中禁用 ${r.packageName}`, () => market.disablePreview(body), () => market.disable(body));
        }}>
        {disableFor?.scope === 'space' ? <Typography.Paragraph>在本空间禁用 {disableFor.packageName}。</Typography.Paragraph> : (
          <Select aria-label="选择空间" style={{ width: '100%' }} value={disableSpace} onChange={setDisableSpace} options={spaceOptions} placeholder="选择空间" data-testid="disable-space" />
        )}
      </Modal>
      <Modal open={pending !== undefined} title={`确认${pending?.title ?? ''}`} okText="确认" onCancel={() => setPending(undefined)} okButtonProps={{ 'data-testid': 'impact-confirm' } as never}
        onOk={() => { const p = pending!; setPending(undefined); void attemptOk(p.run).then((ok) => ok && refresh()); }}>
        <Typography.Paragraph data-testid="impact-text">{pending ? impactText(pending.impact) : ''}</Typography.Paragraph>
      </Modal>
    </div>
  );
}
