import { dataErrorText } from './errors.ts';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Space, Table, Tag, Typography } from 'antd';
import { dataGateway, type DataPluginSummary } from '../../api/data-gateway.ts';
import { displayText } from '../../text/invisible.ts';
import { RUNTIME_DISABLED_TEXT, SANDBOX_TEXT, codeText } from '../codes.ts';

/** Spec 045 AC11: the tenant's data plugins (spec 044 `listDataPlugins`); the detail opens `#/console/data-plugins/<id>`. */
export function DataPluginsPage({ onOpen }: { onOpen: (installId: string) => void }) {
  const q = useQuery({ queryKey: ['console', 'data-plugins'], queryFn: dataGateway.plugins, retry: false });
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>数据插件</Typography.Title>
        <Button href="#/plugins/discover">到插件市场安装数据插件</Button>
      </Space>
      <Typography.Paragraph type="secondary">数据插件只能由租户管理员以租户或空间范围安装。</Typography.Paragraph>
      {q.isError ? (
        <Alert type="error" showIcon title={dataErrorText(q.error)} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} data-testid="data-plugins-error" />
      ) : (
        <Table<DataPluginSummary> rowKey="installId" size="small" loading={q.isLoading} dataSource={q.data ?? []} pagination={false} data-testid="data-plugins"
          onRow={(r) => ({ onClick: () => onOpen(r.installId), style: { cursor: 'pointer' } })}
          columns={[
            { title: '条目', render: (_: unknown, r: DataPluginSummary) => displayText(r.title, 60) },
            { title: '范围', render: (_: unknown, r: DataPluginSummary) => (r.scope === 'tenant' ? '全租户' : '空间') },
            { title: '绑定', render: (_: unknown, r: DataPluginSummary) => (r.bindingsComplete ? <Tag color="green">完整</Tag> : <Tag color="orange">请完成绑定</Tag>) },
            { title: '工具', render: (_: unknown, r: DataPluginSummary) => `待确认 ${r.tools.pending} · 已确认 ${r.tools.confirmed} · 被拦截 ${r.tools.blocked} · 写工具不支持 ${r.tools.writeUnsupported}` },
            { title: '沙箱', render: (_: unknown, r: DataPluginSummary) => <>{codeText(SANDBOX_TEXT, r.sandbox)}{r.disabledReason ? `（${codeText(RUNTIME_DISABLED_TEXT, r.disabledReason)}）` : ''}</> },
            { title: '最近 24 小时', render: (_: unknown, r: DataPluginSummary) => `调用 ${r.calls24h} · 拒绝 ${r.denials24h}` },
          ]} />
      )}
    </div>
  );
}
