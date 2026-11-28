// Spec 056 package A (module 11): approvals and human confirmation. Write-back and question to-dos as metadata only (the
// server never sends titles, questions or answers; decisions stay with the member in the workbench), break-glass and
// access grants as embedded tabs.
import { useQuery } from '@tanstack/react-query';
import { Select, Space, Statistic, Table, Tabs, Tag, Typography } from 'antd';
import { useState } from 'react';
import { governanceApi, type ApprovalMeta, type ApprovalStatusFilter } from '../../api/governance.ts';
import { formatDateTime } from '../../components/time.ts';
import { displayText } from '../../text/invisible.ts';
import { BreakGlassPage } from '../BreakGlassPage.tsx';
import { GrantsPage } from '../GrantsPage.tsx';
import { ReadError, useManagedSpaces } from './common.tsx';

export const APPROVAL_STATUS_TEXT: Record<string, string> = { pending: '待处理', answered: '已答复', approved: '已批准', rejected: '已拒绝', expired: '已超时', cancelled: '已取消' };
const KIND_TEXT: Record<string, string> = { write: '写回审批', question: '提问' };
const STATUS_COLOR: Record<string, string> = { pending: 'gold', approved: 'green', answered: 'green', rejected: 'red', expired: 'default', cancelled: 'default' };

function ToDos({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const [status, setStatus] = useState<ApprovalStatusFilter | ''>('');
  const [spaceId, setSpaceId] = useState<string>('');
  const { spaces } = useManagedSpaces(isAdmin, ownedSpaces);
  const q = useQuery({
    queryKey: ['governance', 'approvals', status, spaceId],
    queryFn: () => governanceApi.approvals({ ...(status === '' ? {} : { status }), ...(spaceId === '' ? {} : { spaceId }) }),
    retry: false,
  });
  const v = q.data;
  return (
    <div data-testid="approvals-overview">
      {v ? (
        <Space size={32} style={{ marginBottom: 12 }} wrap data-testid="approval-counts">
          <Statistic title="待处理" value={v.counts.pending} />
          <Statistic title="其中逾期" value={v.overdue} styles={v.overdue > 0 ? { content: { color: 'var(--ant-color-error)' } } : undefined} />
          <Statistic title="已批准 / 已答复" value={v.counts.approved + v.counts.answered} />
          <Statistic title="已拒绝" value={v.counts.rejected} />
          <Statistic title="已超时 / 已取消" value={v.counts.expired + v.counts.cancelled} />
        </Space>
      ) : null}
      <Space style={{ marginBottom: 12 }} wrap>
        <Select
          size="small"
          style={{ width: 140 }}
          value={status}
          onChange={setStatus}
          aria-label="状态"
          options={[{ value: '', label: '全部状态' }, ...Object.entries(APPROVAL_STATUS_TEXT).map(([value, label]) => ({ value, label }))]}
        />
        <Select
          size="small"
          style={{ width: 220 }}
          value={spaceId}
          onChange={setSpaceId}
          aria-label="空间"
          options={[{ value: '', label: isAdmin ? '全部空间' : '我负责的全部空间' }, ...spaces.map((s) => ({ value: s.id, label: displayText(s.name) }))]}
        />
      </Space>
      {q.isError ? <ReadError query={q} /> : null}
      {v ? (
        <>
          <Table
            size="small"
            rowKey="id"
            dataSource={v.items}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            data-testid="approvals-table"
            locale={{ emptyText: '没有待办' }}
            columns={[
              { title: '编号', dataIndex: 'id', render: (id: string) => <Typography.Text code>{id.slice(0, 8)}</Typography.Text> },
              { title: '类型', dataIndex: 'kind', render: (k: string) => KIND_TEXT[k] ?? k },
              { title: '状态', dataIndex: 'status', render: (s: string, r: ApprovalMeta) => <><Tag color={STATUS_COLOR[s]}>{APPROVAL_STATUS_TEXT[s] ?? s}</Tag>{r.overdue ? <Tag color="red">逾期</Tag> : null}</> },
              { title: '空间', dataIndex: 'spaceName', render: (n: string) => displayText(n) },
              { title: '成员', key: 'member', render: (_: unknown, r: ApprovalMeta) => displayText(r.member.displayName) },
              { title: '创建', dataIndex: 'createdAt', render: (t: string) => formatDateTime(t) },
              { title: '到期', dataIndex: 'expiresAt', render: (t: string) => formatDateTime(t) },
              { title: '处理', dataIndex: 'decidedAt', render: (t: string | null) => (t === null ? '—' : formatDateTime(t)) },
            ]}
          />
          {v.truncated ? <Typography.Text type="secondary">只显示最新 200 条；计数为全部。</Typography.Text> : null}
          <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
            这里只显示待办的元数据（不含标题、问题与答复）。写回与提问由待办所属成员在工作台"待办"中处理。
          </Typography.Paragraph>
        </>
      ) : null}
    </div>
  );
}

export function ApprovalsPage({ isAdmin, ownedSpaces, canSeeBreakGlass, canReviewBreakGlass }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[]; canSeeBreakGlass: boolean; canReviewBreakGlass: boolean }) {
  return (
    <div data-testid="approvals-page">
      <Typography.Title level={4} className="gl-serif" style={{ marginTop: 0 }}>审批与人工确认</Typography.Title>
      <Tabs
        items={[
          { key: 'todos', label: '写回与提问', children: <ToDos isAdmin={isAdmin} ownedSpaces={ownedSpaces} /> },
          ...(canSeeBreakGlass ? [{ key: 'break-glass', label: '紧急访问', children: <BreakGlassPage canReview={canReviewBreakGlass} /> }] : []),
          { key: 'grants', label: '访问授权', children: <GrantsPage /> },
        ]}
      />
    </div>
  );
}
