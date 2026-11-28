// Spec 056 package D (module 9): 控制台 › 产物中心. Tabs 待审核 / 已发布 / 全部 (with source session, model, author, time);
// the detail shows the content as restricted Markdown (SafeMarkdown) and, for the reviewer, 批准 / 退回. The server decides
// who reviews (space owner for space scope, tenant admin for tenant scope; never the author) — the buttons follow its
// `canReview` and every request is checked again there.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Descriptions, Empty, Input, Space, Table, Tabs, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { admin } from '../../api/admin.ts';
import { artifactsApi, SCOPE_TEXT, STATUS_TEXT, type Artifact, type ArtifactStatus } from '../../api/artifacts.ts';
import { SafeMarkdown } from '../../components/SafeMarkdown.tsx';
import { displayText } from '../../text/invisible.ts';
import { attempt } from '../shared.tsx';

type SpaceRef = { id: string; name: string };
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '—');
const STATUS_COLOR: Record<ArtifactStatus, string> = { draft: 'default', pending: 'orange', published: 'green', rejected: 'red', withdrawn: 'default' };

export function ArtifactDetail({ id, onDecided }: { id: string; onDecided: () => void }) {
  const detail = useQuery({ queryKey: ['artifact', id], queryFn: () => artifactsApi.get(id), retry: false });
  const [note, setNote] = useState('');
  if (detail.isError) return <Alert type="error" showIcon title="产物读取失败或你无权查看" />;
  const a = detail.data;
  if (a === undefined) return null;
  const decide = async (fn: () => Promise<Artifact>, done: string) => {
    if ((await attempt(fn)) !== undefined) {
      void message.success(done);
      setNote('');
      onDecided();
      void detail.refetch();
    }
  };
  return (
    <div data-testid="artifact-detail" style={{ marginTop: 16 }}>
      <Descriptions size="small" column={2} bordered>
        <Descriptions.Item label="标题">{displayText(a.title, 100)}</Descriptions.Item>
        <Descriptions.Item label="状态">
          <Tag color={STATUS_COLOR[a.status]}>{STATUS_TEXT[a.status]}</Tag>
          {SCOPE_TEXT[a.scope]}范围
        </Descriptions.Item>
        <Descriptions.Item label="作者">{a.authorName ? `${displayText(a.authorName, 40)}（${a.authorLogin ?? ''}）` : a.authorId.slice(0, 8)}</Descriptions.Item>
        <Descriptions.Item label="所用模型">{a.model ?? '—'}</Descriptions.Item>
        <Descriptions.Item label="来源会话">
          <span className="gl-mono">{`${a.sourceSessionId.slice(0, 8)} · 第 ${a.sourceSeq} 条`}</span>
        </Descriptions.Item>
        <Descriptions.Item label="时间">{`沉淀 ${when(a.createdAt)}${a.submittedAt ? ` · 申请 ${when(a.submittedAt)}` : ''}${a.decidedAt ? ` · 决定 ${when(a.decidedAt)}` : ''}`}</Descriptions.Item>
        {a.reviewNote ? (
          <Descriptions.Item label="退回意见" span={2}>
            {displayText(a.reviewNote, 200)}
          </Descriptions.Item>
        ) : null}
      </Descriptions>
      <Typography.Text strong style={{ display: 'block', margin: '12px 0 4px' }}>
        内容
      </Typography.Text>
      <div style={{ border: '1px solid var(--gl-border, #e5e5e5)', borderRadius: 8, padding: 12, maxHeight: 420, overflow: 'auto' }}>
        <SafeMarkdown text={a.content ?? ''} breaks testId="artifact-content" />
      </div>
      {a.canReview ? (
        <Space style={{ marginTop: 12 }} wrap>
          <Button type="primary" onClick={() => void decide(() => artifactsApi.approve(a.id), '已发布')} data-testid="artifact-approve">
            批准发布
          </Button>
          <Input aria-label="退回意见" placeholder="退回意见（可选，≤ 200 字）" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} style={{ width: 280 }} />
          <Button danger onClick={() => void decide(() => artifactsApi.reject(a.id, note), '已退回')} data-testid="artifact-reject">
            退回
          </Button>
        </Space>
      ) : a.status === 'pending' ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 12 }}>
          {a.scope === 'space' ? '空间范围的产物由该空间负责人审核；作者不能审核自己的产物。' : '租户范围的产物由租户管理员审核；作者不能审核自己的产物。'}
        </Typography.Paragraph>
      ) : null}
    </div>
  );
}

function ArtifactList({ status, spaces }: { status: ArtifactStatus | undefined; spaces: SpaceRef[] }) {
  const qc = useQueryClient();
  const rows = useQuery({ queryKey: ['artifact-reviews', status ?? 'all'], queryFn: () => artifactsApi.review(status === undefined ? {} : { status }), retry: false });
  const [openId, setOpenId] = useState<string>();
  const names = new Map(spaces.map((s) => [s.id, s.name]));
  return (
    <div>
      <Table
        size="small"
        rowKey="id"
        dataSource={rows.data ?? []}
        locale={{ emptyText: rows.isError ? '读取失败' : status === 'pending' ? '没有待审核的产物' : '没有产物' }}
        onRow={(a) => ({ onClick: () => setOpenId(a.id), style: { cursor: 'pointer' } })}
        rowClassName={(a) => (a.id === openId ? 'ant-table-row-selected' : '')}
        columns={[
          { title: '标题', dataIndex: 'title', render: (v: string) => displayText(v, 80) },
          { title: '状态', dataIndex: 'status', width: 90, render: (v: ArtifactStatus) => <Tag color={STATUS_COLOR[v]}>{STATUS_TEXT[v]}</Tag> },
          { title: '范围', render: (_: unknown, a: Artifact) => (a.scope === 'space' ? `空间 · ${names.get(a.spaceId) ?? a.spaceId.slice(0, 8)}` : SCOPE_TEXT[a.scope]), width: 160 },
          { title: '作者', render: (_: unknown, a: Artifact) => (a.authorName ? displayText(a.authorName, 40) : a.authorId.slice(0, 8)), width: 120 },
          { title: '来源会话', dataIndex: 'sourceSessionId', render: (v: string) => <span className="gl-mono">{v.slice(0, 8)}</span>, width: 100 },
          { title: '模型', dataIndex: 'model', render: (v: string | null) => v ?? '—', width: 140 },
          { title: '时间', dataIndex: 'updatedAt', render: when, width: 170 },
          { title: '', width: 80, render: (_: unknown, a: Artifact) => (a.canReview ? <Tag color="orange">待你审核</Tag> : null) },
        ]}
        data-testid="artifact-rows"
      />
      {openId !== undefined ? <ArtifactDetail key={openId} id={openId} onDecided={() => void qc.invalidateQueries({ queryKey: ['artifact-reviews'] })} /> : null}
    </div>
  );
}

export function ArtifactsPage({ ownedSpaces, isAdmin }: { isAdmin: boolean; ownedSpaces: SpaceRef[] }) {
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin });
  if (!isAdmin && ownedSpaces.length === 0) return <Empty description="只有租户管理员或空间负责人可以审核产物" />;
  const names = isAdmin ? (all.data ?? []) : ownedSpaces;
  return (
    <div data-testid="artifacts-page">
      <Alert type="info" showIcon style={{ marginBottom: 12 }} title="产物由成员在工作台把一条助手回复“沉淀为产物”而来，内容由服务端从会话记录中取出。空间范围由空间负责人、全院范围由租户管理员审核；作者不能审核自己的产物。" />
      <Tabs
        destroyOnHidden
        items={[
          { key: 'pending', label: '待审核', children: <ArtifactList status="pending" spaces={names} /> },
          { key: 'published', label: '已发布', children: <ArtifactList status="published" spaces={names} /> },
          { key: 'all', label: '全部', children: <ArtifactList status={undefined} spaces={names} /> },
        ]}
      />
    </div>
  );
}
