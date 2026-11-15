import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Popconfirm, Select, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { api, type SpaceGrant, type SpaceGrantStatus } from '../api/client.ts';
import { formatDateTime, formatMinutes } from '../components/time.ts';
import { zh } from '../i18n/zh.ts';
import { attempt } from './shared.tsx';

const STATUS_COLOR: Record<string, string> = { pending: 'gold', approved: 'green', rejected: 'default', ended: 'default' };

/**
 * Spec 017 AC8 / AC10: grants of the spaces one owns (tenant admins: every space, metadata only — the server sends
 * `reason: null`). Approved grants can be revoked here; requests are decided in the workbench to-do centre.
 */
export function GrantsPage() {
  const qc = useQueryClient();
  const [status, setStatus] = useState<SpaceGrantStatus | ''>('');
  const grants = useQuery({ queryKey: ['space-grants', 'managed', status === '' ? 'all' : status], queryFn: () => api.spaceGrants('managed', status === '' ? undefined : status) });
  const revoke = (g: SpaceGrant) =>
    void attempt(() => api.revokeGrant(g.id)).finally(() => {
      void qc.invalidateQueries({ queryKey: ['space-grants'] });
    });
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          访问授权
        </Typography.Title>
        <Select
          size="small"
          aria-label="状态"
          style={{ minWidth: 120 }}
          value={status}
          onChange={setStatus}
          options={[{ value: '', label: '全部' }, ...(['pending', 'approved', 'rejected', 'ended'] as const).map((s) => ({ value: s, label: zh.grant.status[s] }))]}
        />
      </Space>
      <Table<SpaceGrant>
        rowKey="id"
        size="small"
        loading={grants.isLoading}
        dataSource={grants.data ?? []}
        pagination={{ pageSize: 20 }}
        columns={[
          { title: '空间', dataIndex: 'spaceName' },
          { title: '申请人', render: (_: unknown, g) => `${g.memberDisplayName}（${g.memberLogin}）` },
          {
            title: '状态',
            render: (_: unknown, g) => <Tag color={STATUS_COLOR[g.status]}>{g.status === 'ended' && g.endReason ? zh.grant.endReason[g.endReason] : zh.grant.status[g.status]}</Tag>,
          },
          { title: '时长', dataIndex: 'durationMinutes', render: (m: number) => formatMinutes(m) },
          { title: '角色', dataIndex: 'roles', render: (r: string[] | null) => (r ? r.join('、') : '—') },
          { title: '生效', dataIndex: 'startsAt', render: formatDateTime },
          { title: '到期', dataIndex: 'expiresAt', render: formatDateTime },
          // Only owners of the space receive the reason; tenant admins see "—".
          { title: '理由', dataIndex: 'reason', render: (r: string | null) => (r === null ? <span className="gl-meta">—</span> : <span style={{ whiteSpace: 'pre-wrap' }}>{r}</span>) },
          {
            title: '操作',
            render: (_: unknown, g) =>
              g.status === 'approved' ? (
                <Popconfirm title="收回该授权？被授权人在该空间的会话将被关闭" onConfirm={() => revoke(g)}>
                  <Button size="small" type="link" danger>
                    收回
                  </Button>
                </Popconfirm>
              ) : null,
          },
        ]}
      />
    </div>
  );
}
