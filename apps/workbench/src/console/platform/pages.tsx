// Spec 045 AC9 / AC12: the platform area — tenants, fallback reviews, revocation requests, the data source allowlist and the
// data plugin runners. Read errors show an error with "重试", never an empty list (spec 007 AC1).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Modal, Popconfirm, Radio, Select, Space, Table, Tag, Typography, message } from 'antd';
import { useState, type ReactNode } from 'react';
import { consoleApi, type AllowlistEntry, type DataRunner, type RevocationRequest, type Tenant, type VersionMeta } from '../../api/admin-console.ts';
import { ApiError } from '../../api/client.ts';
import { formatDateTime } from '../../components/time.ts';
import { displayText } from '../../text/invisible.ts';
import { ALLOWLIST_RULE_TEXT, STATE_TEXT, codeText } from '../codes.ts';
import { attempt, attemptOk } from '../shared.tsx';

export function LoadError({ q }: { q: { error: unknown; refetch: () => unknown } }): ReactNode {
  const tooLarge = q.error instanceof ApiError && q.error.code === 'result-too-large';
  return <Alert type="error" showIcon title={tooLarge ? '数量超过控制台可显示的上限，请联系运维' : q.error instanceof Error ? q.error.message : '读取失败'} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} data-testid="load-error" />;
}

export function TenantsPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['console', 'tenants'], queryFn: consoleApi.tenants, retry: false });
  const [creating, setCreating] = useState(false);
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>租户</Typography.Title>
        <Button type="primary" onClick={() => setCreating(true)}>开通租户</Button>
      </Space>
      {q.isError ? <LoadError q={q} /> : (
        <Table<Tenant> rowKey="id" size="small" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="tenants"
          columns={[{ title: '代码', dataIndex: 'code', render: (c: string) => <span className="gl-mono">{c}</span> }, { title: '名称', render: (_: unknown, t: Tenant) => displayText(t.name, 60) }, { title: '状态', dataIndex: 'status', render: (s: string) => (s === 'active' ? '启用' : '停用') }]} />
      )}
      <Modal open={creating} title="开通租户" footer={null} onCancel={() => setCreating(false)} destroyOnHidden>
        <Form layout="vertical" onFinish={(v: { code: string; name: string }) => void attempt(() => consoleApi.createTenant({ code: v.code.trim(), name: v.name.trim() })).then((r) => { if (r) { setCreating(false); void qc.invalidateQueries({ queryKey: ['console', 'tenants'] }); } })}>
          <Form.Item name="code" label="代码" rules={[{ required: true, message: '请填写代码' }]}><Input /></Form.Item>
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请填写名称' }]}><Input /></Form.Item>
          <Button type="primary" htmlType="submit">开通</Button>
        </Form>
      </Modal>
    </div>
  );
}

/** Fallback reviews assigned to the caller (the reviewed tenant's id only, nothing else of it). */
export function FallbackReviews({ onOpen }: { onOpen: (source: 'fallback', versionId: string) => void }) {
  const q = useQuery({ queryKey: ['console', 'fallback'], queryFn: consoleApi.fallbackReviews, retry: false });
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">兜底审核</Typography.Title>
      {q.isError ? <LoadError q={q} /> : (
        <Table<VersionMeta> rowKey="versionId" size="small" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="fallback-reviews"
          onRow={(v) => ({ onClick: () => onOpen('fallback', v.versionId), style: { cursor: 'pointer' } })}
          columns={[
            { title: '条目', render: (_: unknown, v: VersionMeta) => displayText(v.entryTitle, 60) },
            { title: '根包名', dataIndex: 'packageName', render: (n: string) => <span className="gl-mono">{n}</span> },
            { title: '版本', dataIndex: 'version', render: (x: string | null) => x ?? '—' },
            { title: '状态', render: (_: unknown, v: VersionMeta) => codeText(STATE_TEXT, v.state) },
            { title: '被审核租户', render: (_: unknown, v: VersionMeta) => <span className="gl-mono">{v.tenantId ?? '—'}</span> },
            { title: '提交时间', dataIndex: 'createdAt', render: formatDateTime },
          ]} />
      )}
    </div>
  );
}

export function RevocationRequestsPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['console', 'revocation-requests'], queryFn: consoleApi.revocationRequests, retry: false });
  const [resolving, setResolving] = useState<RevocationRequest>();
  const [action, setAction] = useState<'revoke' | 'dismiss'>('revoke');
  const [reason, setReason] = useState('');
  const [versionId, setVersionId] = useState('');
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">撤回请求</Typography.Title>
      {q.isError ? <LoadError q={q} /> : (
        <Table<RevocationRequest> rowKey="sha256" size="small" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="revocation-requests"
          columns={[
            { title: '杂凑', render: (_: unknown, r: RevocationRequest) => <span className="gl-mono">{r.sha256.slice(0, 16)}</span> },
            { title: '首次 / 最近', render: (_: unknown, r: RevocationRequest) => `${formatDateTime(r.firstAt)} / ${formatDateTime(r.lastAt)}` },
            { title: '次数', dataIndex: 'count' },
            { title: '状态', render: (_: unknown, r: RevocationRequest) => (r.resolvedAt ? `已处理（${formatDateTime(r.resolvedAt)}）` : <Tag color="orange">未处理</Tag>) },
            { title: '操作', render: (_: unknown, r: RevocationRequest) => (r.resolvedAt ? null : <Button size="small" onClick={() => { setResolving(r); setReason(''); setVersionId(''); }} data-testid="revocation-resolve">处理</Button>) },
          ]} />
      )}
      <Modal open={resolving !== undefined} title="处理撤回请求" okText="提交" okButtonProps={{ disabled: reason.trim() === '', 'data-testid': 'revocation-submit' } as never} onCancel={() => setResolving(undefined)}
        onOk={() => void attemptOk(() => consoleApi.resolveRevocation(resolving!.sha256, { action, reason: reason.trim(), ...(action === 'revoke' && versionId.trim() !== '' ? { versionId: versionId.trim() } : {}) })).then((ok) => { if (ok) { setResolving(undefined); void qc.invalidateQueries({ queryKey: ['console', 'revocation-requests'] }); } })}>
        <Space orientation="vertical" style={{ width: '100%' }}>
          <Radio.Group value={action} onChange={(e) => setAction(e.target.value as 'revoke' | 'dismiss')} options={[{ value: 'revoke', label: '全平台撤回' }, { value: 'dismiss', label: '不处理' }]} />
          {action === 'revoke' ? <Input aria-label="同时安全撤回的平台版本" placeholder="可选：同时安全撤回的平台版本标识" value={versionId} onChange={(e) => setVersionId(e.target.value)} /> : null}
          <Input.TextArea aria-label="原因" placeholder="原因（必填）" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Space>
      </Modal>
    </div>
  );
}

/** AC12: the allowlist per tenant; deleting asks first (sources no longer covered are disabled at once). */
export function AllowlistPage() {
  const qc = useQueryClient();
  const tenants = useQuery({ queryKey: ['console', 'tenants'], queryFn: consoleApi.tenants, retry: false });
  const [tenantId, setTenantId] = useState<string>();
  const q = useQuery({ queryKey: ['console', 'allowlist', tenantId], queryFn: () => consoleApi.allowlist(tenantId!), enabled: tenantId !== undefined, retry: false });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console', 'allowlist'] });
  const create = async (v: { cidr: string; ports: string; hostSuffix?: string; note?: string }) => {
    try {
      await consoleApi.createAllowlist({ tenantId: tenantId!, cidr: v.cidr.trim(), ports: v.ports.split(/[,，\s]+/).filter(Boolean).map(Number), ...(v.hostSuffix ? { hostSuffix: v.hostSuffix.trim() } : {}), ...(v.note ? { note: v.note.trim() } : {}) });
      refresh();
    } catch (e) {
      void message.error(e instanceof ApiError ? (e.details.length > 0 ? e.details.map((d) => ALLOWLIST_RULE_TEXT[d] ?? d).join('；') : e.message) : String(e));
    }
  };
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>数据源允许清单</Typography.Title>
        <Select aria-label="租户" style={{ width: 240 }} placeholder="选择租户（可输入代码搜索）" showSearch optionFilterProp="label" value={tenantId} onChange={setTenantId} options={(tenants.data ?? []).map((t) => ({ value: t.id, label: `${displayText(t.name, 40)}（${t.code}）` }))} data-testid="allowlist-tenant" />
      </Space>
      {tenants.isError ? <LoadError q={tenants} /> : null}
      {tenantId !== undefined ? (
        <>
          <Form layout="inline" onFinish={(v) => void create(v as never)} style={{ marginBottom: 12, rowGap: 8 }}>
            <Form.Item name="cidr" rules={[{ required: true, message: '请填写 CIDR' }]}><Input aria-label="CIDR" placeholder="如 10.0.0.5/32" /></Form.Item>
            <Form.Item name="ports" rules={[{ required: true, message: '请填写端口' }]}><Input aria-label="端口" placeholder="端口，逗号分隔" /></Form.Item>
            <Form.Item name="hostSuffix"><Input aria-label="主机名后缀" placeholder="可选：主机名后缀" /></Form.Item>
            <Form.Item name="note"><Input aria-label="说明" placeholder="可选：说明" /></Form.Item>
            <Button type="primary" htmlType="submit" data-testid="allowlist-add">新增</Button>
          </Form>
          {q.isError ? <LoadError q={q} /> : (
            <Table<AllowlistEntry> rowKey="entryId" size="small" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="allowlist"
              columns={[
                { title: 'CIDR', dataIndex: 'cidr', render: (c: string) => <span className="gl-mono">{c}</span> }, { title: '端口', render: (_: unknown, e: AllowlistEntry) => e.ports.join('、') },
                { title: '主机名后缀', render: (_: unknown, e: AllowlistEntry) => e.hostSuffix ?? '—' }, { title: '说明', render: (_: unknown, e: AllowlistEntry) => displayText(e.note, 80) },
                {
                  title: '操作',
                  render: (_: unknown, e: AllowlistEntry) => (
                    <Popconfirm title="不再被覆盖的数据源将立即停用，绑定它的数据沙箱停止。确定删除？" onConfirm={() => void attemptOk(() => consoleApi.deleteAllowlist(e.entryId)).then((ok) => ok && refresh())}>
                      <Button size="small" danger data-testid="allowlist-delete">删除</Button>
                    </Popconfirm>
                  ),
                },
              ]} />
          )}
        </>
      ) : null}
    </div>
  );
}

export function DataRunnersPage() {
  const q = useQuery({ queryKey: ['console', 'runners'], queryFn: consoleApi.runners, retry: false });
  const tenants = useQuery({ queryKey: ['console', 'tenants'], queryFn: consoleApi.tenants, retry: false });
  const name = (id: string | null) => (id === null ? '—' : (tenants.data?.find((t) => t.id === id)?.name ?? id));
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">数据插件运行器</Typography.Title>
      {q.isError ? <LoadError q={q} /> : (
        <Table<DataRunner> rowKey="runnerId" size="small" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="runners"
          columns={[
            { title: '运行器', dataIndex: 'runnerId', render: (r: string) => <span className="gl-mono">{r}</span> },
            { title: '固定的租户', render: (_: unknown, r: DataRunner) => displayText(name(r.tenantId), 40) },
            { title: '监督判定', render: (_: unknown, r: DataRunner) => <Tag color={r.verdict === 'ok' ? 'green' : 'red'}>{r.verdict}</Tag> },
            { title: '沙箱数', dataIndex: 'sandboxes' },
            { title: '固定一致', render: (_: unknown, r: DataRunner) => (r.pinMatches ? <Tag color="green">一致</Tag> : <Tag color="red">不一致</Tag>) },
          ]} />
      )}
    </div>
  );
}
