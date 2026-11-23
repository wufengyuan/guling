import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { DataCredentials } from './DataCredentials.tsx';
import { dataAttempt, dataErrorText } from './errors.ts';
import { useState } from 'react';
import { consoleApi } from '../../api/admin-console.ts';
import { dataGateway, type DataSource } from '../../api/data-gateway.ts';
import { formatDateTime } from '../../components/time.ts';
import { displayText } from '../../text/invisible.ts';
import { SOURCE_DISABLED_TEXT, codeText } from '../codes.ts';

/** AC11: a refused registration shows only the generic reason (the specific one is in the audit chain) and the next step. */
export function registerErrorText(e: unknown): string {
  return dataErrorText(e);
}

/** Spec 045 AC11: data sources (register DNS host names only, refresh, delete when unbound). */
export function DataSourcesPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['console', 'data-sources'], queryFn: dataGateway.sources, retry: false });
  const [creating, setCreating] = useState(false);
  const [registerError, setRegisterError] = useState<string | undefined>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console', 'data-sources'] });
  const register = async (v: { name: string; protocol: 'postgresql' | 'https' | 'tls'; hostname: string; port: number }) => {
    setRegisterError(undefined);
    try {
      await consoleApi.registerSource({ ...v, hostname: v.hostname.trim() });
      setCreating(false);
      refresh();
    } catch (e) {
      // Shown inside the dialog (a toast behind the modal was easy to miss).
      setRegisterError(registerErrorText(e));
    }
  };
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>数据源</Typography.Title>
        <Button type="primary" onClick={() => setCreating(true)} data-testid="source-new">登记数据源</Button>
      </Space>
      {q.isError ? <Alert type="error" showIcon title={dataErrorText(q.error)} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} /> : (
        <Table<DataSource> rowKey="sourceId" size="small" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="data-sources"
          columns={[
            { title: '名称', render: (_: unknown, s: DataSource) => displayText(s.name, 40) },
            { title: '协议', dataIndex: 'protocol' },
            { title: '主机名', render: (_: unknown, s: DataSource) => <span className="gl-mono">{s.hostname}:{s.port}</span> },
            { title: '状态', render: (_: unknown, s: DataSource) => (s.state === 'active' ? <Tag color="green">启用</Tag> : <Tag color="red">停用：{codeText(SOURCE_DISABLED_TEXT, s.disabledReason)}</Tag>) },
            { title: '钉住的地址', render: (_: unknown, s: DataSource) => `${s.pinned.join('、')}${s.pinnedAt ? `（${formatDateTime(s.pinnedAt)}）` : ''}` },
            { title: '允许清单条目', render: (_: unknown, s: DataSource) => <span className="gl-mono">{s.allowlistEntryId?.slice(0, 8) ?? '—'}</span> },
            { title: '绑定数', dataIndex: 'bindings' },
            {
              title: '操作',
              render: (_: unknown, s: DataSource) => (
                <Space>
                  <Button size="small" onClick={() => void dataAttempt(() => consoleApi.refreshSource(s.sourceId)).then((ok) => ok && refresh())}>刷新</Button>
                  <Tooltip title={s.bindings > 0 ? '仍有绑定，不能删除' : undefined}>
                    <Popconfirm title="删除该数据源？" disabled={s.bindings > 0} onConfirm={() => void dataAttempt(() => consoleApi.deleteSource(s.sourceId)).then((ok) => ok && refresh())}>
                      <Button size="small" danger disabled={s.bindings > 0} data-testid="source-delete">删除</Button>
                    </Popconfirm>
                  </Tooltip>
                </Space>
              ),
            },
          ]} />
      )}
      <DataCredentials />
      <Modal open={creating} title="登记数据源" footer={null} onCancel={() => { setCreating(false); setRegisterError(undefined); }} destroyOnHidden>
        {registerError ? <Alert type="error" showIcon title={registerError} style={{ marginBottom: 12 }} data-testid="source-error" /> : null}
        <Form layout="vertical" onFinish={(v) => void register(v as never)} initialValues={{ protocol: 'postgresql', port: 5432 }}>
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请填写名称' }]}><Input maxLength={40} /></Form.Item>
          <Form.Item name="protocol" label="协议"><Select options={[{ value: 'postgresql', label: 'PostgreSQL' }, { value: 'https', label: 'HTTPS' }, { value: 'tls', label: 'TLS' }]} /></Form.Item>
          <Form.Item name="hostname" label="主机名" extra="只接受 DNS 主机名，不接受 IP 地址" rules={[{ required: true, message: '请填写主机名' }]}><Input aria-label="主机名" /></Form.Item>
          <Form.Item name="port" label="端口" rules={[{ required: true }]}><InputNumber min={1} max={65535} /></Form.Item>
          <Button type="primary" htmlType="submit" data-testid="source-submit">登记</Button>
        </Form>
      </Modal>
    </div>
  );
}
