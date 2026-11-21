import type { UseInfiniteQueryResult, InfiniteData } from '@tanstack/react-query';
import { Alert, Button, Descriptions, Empty, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import type { AuditArchive, CheckpointSummary } from '../api/admin.ts';
import { ApiError } from '../api/client.ts';
import { formatDateTime, formatMinutes } from '../components/time.ts';
import { ForensicExportDialog } from './ForensicExportDialog.tsx';
import { RetentionPending, RetentionSetting } from './RetentionSetting.tsx';

/** Chain and checkpoint reason codes (spec 005 / spec 018 AC7). */
export const REASON: Record<string, string> = {
  gap: '序号缺失',
  'prev-mismatch': '前序哈希不符',
  'hash-mismatch': '哈希不符',
  'unknown-alg': '未知算法',
  'alg-switch-missing': '切换为 SM3 时缺少算法切换记录',
  'alg-downgrade': 'SM3 之后出现 SHA-256 行（算法降级）',
  'checkpoint-signature': '检查点签名无效或正文与哈希不符',
  'checkpoint-link': '检查点序号或前序哈希断开',
  'checkpoint-anchor': '检查点锚定的链头已不在或被改写',
  'checkpoint-broken': '最新检查点有未处置的断点',
};
export const reasonText = (r: string | undefined) => (r === undefined ? '未知原因' : (REASON[r] ?? r));

/** Signed later than this after the cutoff = "迟签" (spec 018 AC9). */
const LATE_SIGNING_SECONDS = 26 * 3600;
const short = (hex: string) => (hex.length > 12 ? `${hex.slice(0, 12)}…` : hex);
const ref = (c: { seq: number; cutoff: string } | null) => (c ? `#${c.seq}（截止 ${formatDateTime(c.cutoff)}）` : '—');

export type ArchiveQuery = UseInfiniteQueryResult<InfiniteData<AuditArchive>>;

export function StatusTag({ status }: { status: 'ok' | 'broken' | 'none' }) {
  if (status === 'ok') return <Tag color="green">正常</Tag>;
  if (status === 'broken') return <Tag color="red">存在断点</Tag>;
  return <Tag>尚无检查点</Tag>;
}

/** Warnings shown above the audit page tabs: archive lag and unresolved breaks are never tucked away. */
export function ArchiveAlerts({ archive }: { archive: AuditArchive | undefined }) {
  if (!archive) return null;
  return (
    <>
      {archive.lagging ? (
        <Alert
          type="warning"
          showIcon
          data-testid="archive-lagging"
          style={{ marginBottom: 12 }}
          title={`归档滞后：最新已归档检查点已落后 ${archive.lagDays ?? '—'} 天（阈值 ${archive.maxLagDays} 天），归档恢复前不清理任何会话`}
        />
      ) : null}
      {archive.breaks.length > 0 ? (
        <Alert
          type="error"
          showIcon
          data-testid="archive-breaks"
          style={{ marginBottom: 12 }}
          title={`审计链有 ${archive.breaks.length} 处未处置的断点`}
          description={
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {archive.breaks.map((b) => (
                <li key={`${b.detectedAt}-${b.auditSeq}-${b.reason}`}>
                  检查点 #{b.detectedAt} 发现，审计序号 {b.auditSeq}：{reasonText(b.reason)}
                </li>
              ))}
            </ul>
          }
        />
      ) : null}
    </>
  );
}

/** Spec 018 AC7: archive status, fingerprints, pending retention shortening, checkpoints; AC8 export entry. */
export function ArchivePanel({ query, canExport, showRetention }: { query: ArchiveQuery; canExport: boolean; showRetention: boolean }) {
  const [exporting, setExporting] = useState(false);
  if (query.isError) return <Alert type="error" showIcon data-testid="archive-error" title={query.error instanceof ApiError ? query.error.message : String(query.error)} />;
  const first = query.data?.pages[0];
  const checkpoints = query.data?.pages.flatMap((p) => p.checkpoints) ?? [];
  return (
    <div data-testid="archive-panel">
      {first ? (
        <>
          <Space style={{ marginBottom: 12 }}>
            {canExport ? (
              <Button type="primary" size="small" onClick={() => setExporting(true)}>
                导出取证包
              </Button>
            ) : null}
          </Space>
          <Descriptions size="small" bordered column={2} style={{ marginBottom: 12 }} data-testid="archive-status">
            <Descriptions.Item label="状态">
              <StatusTag status={first.status} />
            </Descriptions.Item>
            <Descriptions.Item label="归档滞后">
              {first.lagDays === null ? '—' : `${first.lagDays} 天`}（阈值 {first.maxLagDays} 天）
              {first.lagging ? (
                <Tag color="orange" style={{ marginLeft: 8 }}>
                  归档滞后
                </Tag>
              ) : null}
            </Descriptions.Item>
            <Descriptions.Item label="最新检查点">{ref(first.latest)}</Descriptions.Item>
            <Descriptions.Item label="最新已归档检查点">{ref(first.latestArchived)}</Descriptions.Item>
          </Descriptions>
          <Typography.Title level={5}>审计公钥指纹</Typography.Title>
          <p className="gl-meta">请与合规登记中的指纹核对；不一致时不要信任该密钥签名的检查点。</p>
          {first.fingerprints.length === 0 ? (
            <p className="gl-meta">—</p>
          ) : (
            <ul data-testid="archive-fingerprints">
              {first.fingerprints.map((f) => (
                <li key={f.kid}>
                  <span className="gl-mono">{f.kid}</span>：<span className="gl-mono">{f.fingerprint}</span>
                </li>
              ))}
            </ul>
          )}
          <RetentionPending pendingDays={first.retentionPending.pendingDays} purgeNotBefore={first.retentionPending.purgeNotBefore} />
        </>
      ) : null}
      <Typography.Title level={5}>检查点</Typography.Title>
      <Table<CheckpointSummary>
        rowKey="seq"
        size="small"
        loading={query.isLoading}
        dataSource={checkpoints}
        pagination={false}
        scroll={{ x: true }}
        locale={{ emptyText: <Empty description="尚无检查点" /> }}
        data-testid="checkpoint-table"
        columns={[
          { title: '序号', dataIndex: 'seq', width: 70 },
          { title: '截止时间', dataIndex: 'cutoff', render: formatDateTime },
          { title: '状态', dataIndex: 'status', render: (s: 'ok' | 'broken') => <StatusTag status={s} /> },
          {
            title: '审计序号 / 链头',
            key: 'audit',
            render: (_: unknown, c) => (
              <span className="gl-mono">
                {c.auditSeq} · {short(c.auditHead)}
              </span>
            ),
          },
          { title: '叶子', dataIndex: 'leaves' },
          { title: '行数', dataIndex: 'rows' },
          { title: '会话异常', dataIndex: 'anomalies', render: (n: number) => (n > 0 ? <Tag color="red">{n}</Tag> : n) },
          { title: '哈希', dataIndex: 'hash', render: (h: string) => <span className="gl-mono">{short(h)}</span> },
          { title: 'kid', dataIndex: 'kid', render: (k: string) => <span className="gl-mono">{k}</span> },
          { title: '已归档', dataIndex: 'archived', render: (a: boolean) => (a ? <Tag color="green">是</Tag> : <Tag color="orange">否</Tag>) },
          {
            title: '签名延迟',
            dataIndex: 'signingDelaySeconds',
            render: (s: number) => (
              <span>
                {formatMinutes(Math.max(0, Math.round(s / 60)))}
                {s > LATE_SIGNING_SECONDS ? (
                  <Tag color="red" style={{ marginLeft: 6 }}>
                    迟签
                  </Tag>
                ) : null}
              </span>
            ),
          },
        ]}
      />
      {query.hasNextPage ? (
        <Button size="small" style={{ marginTop: 8 }} loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          加载更多
        </Button>
      ) : null}
      {showRetention ? (
        <div style={{ marginTop: 16 }}>
          {/* The pending shortening is already shown above, from the archive status. */}
          <RetentionSetting canEdit={false} hidePending />
        </div>
      ) : null}
      {/* Unmounted on close: the one-time password leaves every state with it. */}
      {exporting && first ? <ForensicExportDialog latest={first.latest?.seq ?? null} onClose={() => setExporting(false)} /> : null}
    </div>
  );
}
