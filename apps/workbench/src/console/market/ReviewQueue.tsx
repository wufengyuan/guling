import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { useState } from 'react';
import { admin } from '../../api/admin.ts';
import { consoleApi, type VersionMeta } from '../../api/admin-console.ts';
import type { Me } from '../../api/client.ts';
import { formatDateTime } from '../../components/time.ts';
import { displayText } from '../../text/invisible.ts';
import { ORIGIN_TEXT, REJECT_TEXT, STATE_TEXT, codeText } from '../codes.ts';
import { FALLBACK_LABEL, UploadDialog } from './dialogs.tsx';

/** AC4: the reviewer column — "本人", "平台审核（兜底）" (never the fallback reviewer's identity) or the member's name. */
export function reviewerLabel(v: Pick<VersionMeta, 'reviewerId' | 'fallbackReview'>, selfId: string, names: ReadonlyMap<string, string>): string {
  if (v.fallbackReview) return FALLBACK_LABEL;
  if (v.reviewerId === null) return '—';
  if (v.reviewerId === selfId) return '本人';
  return names.get(v.reviewerId) ?? v.reviewerId.slice(0, 8);
}

/** AC4: "待我审核" (assigned to me, pending), "本单位全部" (state filter), "我的提交". */
export function groupQueue(list: readonly VersionMeta[], selfId: string) {
  return {
    mine: list.filter((v) => v.state === 'pending-review' && v.reviewerId === selfId && !v.fallbackReview),
    all: [...list],
    submitted: list.filter((v) => v.submittedBy === selfId),
  };
}

export function ReviewQueue({ source, me, onOpen }: { source: 'tenant' | 'platform'; me: Me; onOpen: (source: 'tenant' | 'platform', versionId: string) => void }) {
  const [state, setState] = useState<string>();
  const [uploading, setUploading] = useState(false);
  const versions = useQuery({ queryKey: ['console', 'versions', source], queryFn: () => consoleApi.versions(source), retry: false });
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false, enabled: source === 'tenant' });
  const names = new Map((members.data ?? []).map((m) => [m.id, displayText(m.displayName, 40)]));
  const title = source === 'tenant' ? '市场审核' : '平台市场审核';
  if (versions.isError) {
    return (
      <div>
        <Typography.Title level={4} className="gl-serif">{title}</Typography.Title>
        <Alert type="error" showIcon title={versions.error instanceof Error ? versions.error.message : '读取失败'} action={<Button size="small" onClick={() => void versions.refetch()}>重试</Button>} data-testid="queue-error" />
      </div>
    );
  }
  const g = groupQueue(versions.data ?? [], me.member.id);
  const table = (rows: VersionMeta[], testId: string) => (
    <Table<VersionMeta>
      rowKey="versionId" size="small" loading={versions.isLoading} dataSource={rows} pagination={{ pageSize: 50 }} data-testid={testId}
      onRow={(v) => ({ onClick: () => onOpen(source, v.versionId), style: { cursor: 'pointer' } })}
      columns={[
        { title: '条目', render: (_: unknown, v: VersionMeta) => displayText(v.entryTitle, 60) },
        { title: '根包名', dataIndex: 'packageName', render: (n: string) => <span className="gl-mono">{n}</span> },
        { title: '版本', dataIndex: 'version', render: (x: string | null) => x ?? '—' },
        { title: '状态', render: (_: unknown, v: VersionMeta) => <Tag>{codeText(STATE_TEXT, v.state)}{v.rejectCode ? `：${codeText(REJECT_TEXT, v.rejectCode)}` : ''}</Tag> },
        { title: '提交者', render: (_: unknown, v: VersionMeta) => (v.submittedBy === me.member.id ? '本人' : names.get(v.submittedBy) ?? v.submittedBy.slice(0, 8)) },
        { title: '审核人', render: (_: unknown, v: VersionMeta) => reviewerLabel(v, me.member.id, names) },
        { title: '提交时间', dataIndex: 'createdAt', render: formatDateTime },
        { title: '来源', render: (_: unknown, v: VersionMeta) => (v.origin ? <Tag>{codeText(ORIGIN_TEXT, v.origin)}</Tag> : null) },
      ]}
    />
  );
  const entries = [...new Map((versions.data ?? []).map((v) => [v.entryId, { entryId: v.entryId, packageName: v.packageName, title: v.entryTitle }])).values()];
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>{title}</Typography.Title>
        {source === 'tenant' ? <Button type="primary" onClick={() => setUploading(true)} data-testid="upload-open">上传插件</Button> : null}
      </Space>
      <Tabs
        items={[
          { key: 'mine', label: `待我审核（${g.mine.length}）`, children: table(g.mine, 'queue-mine') },
          {
            key: 'all', label: source === 'tenant' ? '本单位全部' : '全部',
            children: (
              <>
                <Select allowClear aria-label="按状态筛选" placeholder="按状态筛选" style={{ width: 180, marginBottom: 8 }} value={state} onChange={setState} options={Object.entries(STATE_TEXT).map(([value, label]) => ({ value, label }))} />
                {table(g.all.filter((v) => state === undefined || v.state === state), 'queue-all')}
              </>
            ),
          },
          { key: 'submitted', label: '我的提交', children: table(g.submitted, 'queue-submitted') },
        ]}
      />
      {uploading ? <UploadDialog open entries={entries} selfId={me.member.id} onClose={() => setUploading(false)} onUploaded={(id) => onOpen('tenant', id)} /> : null}
    </div>
  );
}
