import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Alert, Button, DatePicker, Form, Input, Radio, Select, Space, Table, Tabs, Typography } from 'antd';
import { useState } from 'react';
import { admin, type AuditEntry, type AuditQuery, type AuditVerification, type VerifyMode } from '../api/admin.ts';
import { formatDateTime } from '../components/time.ts';
import { ArchiveAlerts, ArchivePanel, reasonText } from './ArchivePanel.tsx';
import { attempt } from './shared.tsx';

const ARCHIVE_PAGE = 20;
const MODE_TEXT: Record<string, string> = { incremental: '增量校验', full: '全量复算' };
/** Spec 045 AC14: the server's fixed categories (design 2.6). */
export const CATEGORY_OPTIONS = [
  { value: 'plugin', label: '插件', note: 'DSH 插件的安装与停用、对话创作与审核试用，以及连接器插件的事件' },
  { value: 'market', label: '市场', note: '市场条目、版本、审核、开放、包决定与撤回' },
  { value: 'data-plugin', label: '数据插件', note: '来自个人实例的调用无法区分是成员、模型还是插件代码发起' },
  { value: 'instance', label: '实例', note: '个人实例与创作实例的停止、重启、重建、工作区与个人实例设置' },
] as const;

function VerifyResult({ v }: { v: AuditVerification }) {
  const cp = v.checkpoint;
  const details = [
    v.mode ? MODE_TEXT[v.mode] : undefined,
    cp ? `最新检查点 #${cp.seq}（截止 ${formatDateTime(cp.cutoff)}，${cp.status === 'ok' ? '正常' : '存在断点'}，签名有效）` : v.ok ? '尚无检查点' : undefined,
    v.unsignedRows === undefined ? undefined : `未签名 ${v.unsignedRows} 条`,
  ].filter((d): d is string => d !== undefined);
  const title = v.ok
    ? `审计链完整：${v.count ?? 0} 条，链头 ${v.head ?? '—'}`
    : v.reason?.startsWith('checkpoint-')
      ? `检查点校验未通过（${reasonText(v.reason)}）${v.seq === undefined ? '' : `，位置 ${v.seq}`}`
      : `审计链在第 ${v.seq ?? '—'} 条起不一致（${reasonText(v.reason)}）`;
  return (
    <>
      <Alert type={v.ok ? 'success' : 'error'} showIcon title={title} description={details.length > 0 ? details.join('；') : undefined} style={{ marginBottom: 12 }} data-testid="verify-result" />
      {v.truncationHint ? (
        <Alert type="warning" showIcon title="链首可能被截断：审计链为空，或第一条不是租户创建记录" style={{ marginBottom: 12 }} data-testid="truncation-hint" />
      ) : null}
    </>
  );
}

/**
 * Spec 007 AC7: auditors filter by type, actor, session and time; verification runs on demand.
 * Spec 018 AC7 / AC8: incremental or full verification, the archive area and the forensic export (auditors only).
 */
/**
 * Instruction changes show only that the content changed and its size (spec 020 AC13): the digest — the old `sha256`
 * or the tenant `hmacSha256` — is never displayed.
 */
export function payloadText(type: string, payload: string): string {
  if (type === 'instructions.updated') {
    try {
      const bytes = (JSON.parse(payload) as { after?: { bytes?: unknown } }).after?.bytes;
      if (typeof bytes === 'number') return `内容已变更（${bytes} 字节）`;
    } catch {
      // fall through to the raw (truncated) text
    }
  }
  // Spec 024 AC14: executor events show the parent and the executor; executor tool calls show the executor, l3 and l3Args.
  if (type.startsWith('executor.') || type === 'tool.called') {
    try {
      const a = (JSON.parse(payload) as { after?: Record<string, unknown> }).after ?? {};
      if (typeof a.executorId === 'string') {
        const parts = [`执行者 ${a.executorId.slice(0, 8)}`, ...(typeof a.parentSessionId === 'string' ? [`父会话 ${a.parentSessionId.slice(0, 8)}`] : []), ...(typeof a.status === 'string' ? [String(a.status)] : []), ...(typeof a.reason === 'string' ? [String(a.reason)] : []), ...(typeof a.mode === 'string' ? [`方式 ${a.mode}`] : []), ...(a.l3 === true ? ['交出 L3'] : []), ...(a.l3Args === true ? ['参数含 L3'] : [])];
        if (type === 'tool.called' && typeof a.tool === 'string') parts.unshift(`${a.tool}：${String(a.decision ?? '')}`);
        return parts.join(' · ');
      }
    } catch {
      // fall through
    }
  }
  return payload.length > 120 ? `${payload.slice(0, 120)}…` : payload;
}

export function AuditPage({ canExport = false, showRetention = false }: { canExport?: boolean; showRetention?: boolean }) {
  const [filter, setFilter] = useState<AuditQuery>({ limit: 50 });
  const [cursors, setCursors] = useState<number[]>([]);
  const [verification, setVerification] = useState<AuditVerification>();
  const [mode, setMode] = useState<VerifyMode>('incremental');
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false });
  const entries = useQuery({ queryKey: ['admin', 'audit', filter], queryFn: () => admin.audit(filter) });
  const archive = useInfiniteQuery({
    queryKey: ['admin', 'audit', 'archive'],
    queryFn: ({ pageParam }) => admin.auditArchive(pageParam, ARCHIVE_PAGE),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
  const nameOf = (actor: string) => (actor === 'system' ? '系统' : (members.data?.find((m) => m.id === actor)?.displayName ?? actor.slice(0, 8)));
  const search = (v: { type?: string; category?: string; actor?: string; sessionId?: string; range?: [{ toISOString(): string }, { toISOString(): string }] }) => {
    setCursors([]);
    setFilter({
      limit: 50,
      ...(v.category ? { category: v.category } : {}),
      ...(v.type ? { type: v.type.trim() } : {}),
      ...(v.actor ? { actor: v.actor.trim() } : {}),
      ...(v.sessionId ? { sessionId: v.sessionId.trim() } : {}),
      ...(v.range ? { from: v.range[0].toISOString(), to: v.range[1].toISOString() } : {}),
    });
  };
  const rows = entries.data ?? [];
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          审计
        </Typography.Title>
        <Radio.Group
          aria-label="校验方式"
          size="small"
          optionType="button"
          value={mode}
          onChange={(e) => setMode(e.target.value as VerifyMode)}
          options={[
            { value: 'incremental', label: '增量' },
            { value: 'full', label: '全量' },
          ]}
        />
        <Button size="small" onClick={() => void attempt(() => admin.verifyAudit(mode)).then((r) => r && setVerification(r))}>
          校验审计链
        </Button>
      </Space>
      {verification ? <VerifyResult v={verification} /> : null}
      <ArchiveAlerts archive={archive.data?.pages[0]} />
      <Tabs
        items={[
          {
            key: 'records',
            label: '审计记录',
            children: (
              <>
                <Form layout="inline" onFinish={(v) => search(v as never)} style={{ marginBottom: 12, rowGap: 8 }}>
                  <Form.Item name="category" label="类别">
                    <Select allowClear aria-label="类别" placeholder="全部" style={{ width: 120 }} options={CATEGORY_OPTIONS.map((c) => ({ value: c.value, label: c.label }))} data-testid="audit-category" />
                  </Form.Item>
                  <Form.Item name="type" label="类型前缀">
                    <Input placeholder="如 approval." allowClear />
                  </Form.Item>
                  <Form.Item name="actor" label="操作者">
                    <Input placeholder="成员标识或 system" allowClear />
                  </Form.Item>
                  <Form.Item name="sessionId" label="会话">
                    <Input placeholder="会话标识" allowClear />
                  </Form.Item>
                  <Form.Item name="range" label="时间">
                    <DatePicker.RangePicker showTime />
                  </Form.Item>
                  <Button type="primary" htmlType="submit">
                    查询
                  </Button>
                </Form>
                {filter.category ? <Alert type="info" showIcon style={{ marginBottom: 8 }} title={CATEGORY_OPTIONS.find((c) => c.value === filter.category)?.note} data-testid="audit-category-note" /> : null}
                <Table<AuditEntry>
                  rowKey="seq"
                  size="small"
                  loading={entries.isLoading}
                  dataSource={rows}
                  pagination={false}
                  columns={[
                    { title: '序号', dataIndex: 'seq', width: 80 },
                    { title: '时间', dataIndex: 'at', render: formatDateTime },
                    { title: '类型', dataIndex: 'type', render: (t: string) => <span className="gl-mono">{t}</span> },
                    { title: '操作者', dataIndex: 'actor', render: nameOf },
                    { title: '对象', dataIndex: 'target', render: (t: string) => <span className="gl-mono">{t}</span> },
                    { title: '载荷', dataIndex: 'payload', render: (p: string, row: { type: string }) => <span className="gl-mono">{payloadText(row.type, p)}</span> },
                  ]}
                />
                <Space style={{ marginTop: 8 }}>
                  <Button
                    size="small"
                    disabled={cursors.length === 0}
                    onClick={() => {
                      const prev = cursors.slice(0, -1);
                      setCursors(prev);
                      const { before: _b, ...rest } = filter;
                      setFilter(prev.length > 0 ? { ...rest, before: prev.at(-1)! } : rest);
                    }}
                  >
                    上一页
                  </Button>
                  <Button
                    size="small"
                    disabled={rows.length < (filter.limit ?? 50)}
                    onClick={() => {
                      const last = rows.at(-1)!.seq;
                      setCursors([...cursors, last]);
                      setFilter({ ...filter, before: last });
                    }}
                  >
                    下一页
                  </Button>
                </Space>
              </>
            ),
          },
          { key: 'archive', label: '归档', children: <ArchivePanel query={archive} canExport={canExport} showRetention={showRetention} /> },
        ]}
      />
    </div>
  );
}
