import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Drawer, Empty, Form, Input, Modal, Radio, Segmented, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { ApiError, api, type AuditEntry, type BreakGlassReport } from '../api/client.ts';
import { formatDateTime, formatMinutes } from '../components/time.ts';

const END_TEXT: Record<string, string> = { user: '本人结束', expired: '到期', 'session-closed': '会话关闭', disabled: '空间关闭紧急访问', 'cap-lowered': '上限调低' };
const NOTE_MAX = 500;

function StatusTag({ r }: { r: BreakGlassReport }) {
  if (r.active) return <Tag color="orange">进行中</Tag>;
  if (r.overdue) return <Tag color="red">已结束 · 待审查</Tag>;
  if (r.reviewStatus === 'appropriate') return <Tag color="green">已审查 · 恰当</Tag>;
  if (r.reviewStatus === 'inappropriate') return <Tag color="volcano">已审查 · 不恰当</Tag>;
  return <Tag>已结束</Tag>;
}

/** The flags the report returns (spec 017 AC16). */
function Flags({ r }: { r: BreakGlassReport }) {
  return (
    <Space size={4} wrap>
      {r.capSetBySelf ? (
        <Tag color="red" data-testid="flag-cap-self">
          上限由本人调整
        </Tag>
      ) : null}
      {r.reviewerRecentAuditor ? <Tag color="gold">审查人为新任审计员（{formatDateTime(r.reviewerAuditorSince)} 起）</Tag> : null}
      <Tag>24 小时内 {r.recentCount} 次</Tag>
      {r.limitHits > 0 ? <Tag color="red">超限 {r.limitHits} 次</Tag> : null}
    </Space>
  );
}

/** The whole session's tool-call audit from the first break-glass on (`getBreakGlassAudit`). */
function SessionAudit({ id }: { id: string }) {
  const audit = useQuery({ queryKey: ['break-glass', 'audit', id], queryFn: () => api.breakGlassAudit(id) });
  if (audit.isError) return <Alert type="error" showIcon title={audit.error instanceof ApiError ? audit.error.message : String(audit.error)} />;
  return (
    <Table<AuditEntry>
      rowKey="seq"
      size="small"
      loading={audit.isLoading}
      dataSource={audit.data ?? []}
      pagination={{ pageSize: 20 }}
      locale={{ emptyText: '该会话没有工具调用审计' }}
      data-testid="break-glass-audit"
      columns={[
        { title: '序号', dataIndex: 'seq', width: 70 },
        { title: '时间', dataIndex: 'at', render: formatDateTime },
        { title: '类型', dataIndex: 'type', render: (t: string) => <span className="gl-mono">{t}</span> },
        { title: '载荷', dataIndex: 'payload', render: (p: string) => <span className="gl-mono">{p.length > 160 ? `${p.slice(0, 160)}…` : p}</span> },
      ]}
    />
  );
}

/** Auditor review of an ended break-glass; the note is L3 free text (request body only, never logged). */
function ReviewDialog({ r, onClose, onDone }: { r: BreakGlassReport; onClose(): void; onDone(): void }) {
  const [outcome, setOutcome] = useState<'appropriate' | 'inappropriate'>();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (outcome === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.reviewBreakGlass(r.id, outcome, note.trim() === '' ? undefined : note.trim());
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      width={820}
      title={<span className="gl-serif">审查紧急访问 · {r.memberDisplayName} · {r.spaceName}</span>}
      okText="提交审查"
      okButtonProps={{ disabled: outcome === undefined }}
      cancelText="取消"
      confirmLoading={busy}
      onOk={() => void submit()}
      onCancel={onClose}
      destroyOnHidden
    >
      <p className="gl-meta">
        开始于 {formatDateTime(r.startedAt)}，申请 {formatMinutes(r.minutes)}，结束于 {formatDateTime(r.endedAt)}（{END_TEXT[r.endReason ?? ''] ?? '—'}）。审查对象是整个会话。
      </p>
      {r.reason ? (
        <p>
          <span className="gl-meta">理由：</span>
          <span style={{ whiteSpace: 'pre-wrap' }}>{r.reason}</span>
        </p>
      ) : null}
      <SessionAudit id={r.id} />
      <Form layout="vertical" style={{ marginTop: 12 }}>
        <Form.Item label="审查结果" required>
          <Radio.Group value={outcome} onChange={(e) => setOutcome(e.target.value as 'appropriate' | 'inappropriate')}>
            <Radio.Button value="appropriate">恰当</Radio.Button>
            <Radio.Button value="inappropriate">不恰当</Radio.Button>
          </Radio.Group>
        </Form.Item>
        <Form.Item label="审查说明" htmlFor="review-note" extra="可选；不要填写患者姓名、证件号、手机号、病历号等标识">
          <Input.TextArea id="review-note" value={note} maxLength={NOTE_MAX} showCount autoSize={{ minRows: 2, maxRows: 5 }} onChange={(e) => setNote(e.target.value)} />
        </Form.Item>
      </Form>
      {error ? <Alert type="error" showIcon title={error} data-testid="review-error" /> : null}
    </Modal>
  );
}

/**
 * Spec 017 AC16: break-glass report grouped by member. Ended and unreviewed rows are red, active ones orange.
 * Auditors see reasons and notes and review; space owners get metadata only from the server and cannot review.
 */
export function BreakGlassPage({ canReview }: { canReview: boolean }) {
  const qc = useQueryClient();
  const [review, setReview] = useState<'pending' | 'all'>('pending');
  const list = useQuery({ queryKey: ['break-glass', review], queryFn: () => api.breakGlassList(review) });
  const [reviewing, setReviewing] = useState<BreakGlassReport>();
  const [auditOf, setAuditOf] = useState<BreakGlassReport>();
  const rows = list.data ?? [];
  const groups = new Map<string, BreakGlassReport[]>();
  for (const r of rows) groups.set(r.memberId, [...(groups.get(r.memberId) ?? []), r]);
  const pending = rows.filter((r) => r.overdue).length;
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          紧急访问
        </Typography.Title>
        <Segmented
          size="small"
          value={review}
          onChange={(v) => setReview(v as 'pending' | 'all')}
          options={[
            { value: 'pending', label: '待审查' },
            { value: 'all', label: '全部' },
          ]}
        />
        {pending > 0 ? (
          <Tag color="red" data-testid="pending-count">
            {pending} 条待审查
          </Tag>
        ) : null}
      </Space>
      {list.isError ? <Alert type="error" showIcon title={list.error instanceof ApiError ? list.error.message : String(list.error)} /> : null}
      {!list.isLoading && rows.length === 0 && !list.isError ? <Empty description={review === 'pending' ? '没有待审查的紧急访问' : '没有紧急访问记录'} /> : null}
      {[...groups].map(([memberId, items]) => (
        <section key={memberId} data-testid="break-glass-member" style={{ marginBottom: 20 }}>
          <div className="gl-serif" style={{ margin: '4px 0 6px', color: 'var(--ink)' }}>
            {items[0]!.memberDisplayName}
            <span className="gl-meta">（{items[0]!.memberLogin}）</span>
            {items.some((r) => r.overdue) ? <Tag color="red" style={{ marginLeft: 8 }}>待审查 {items.filter((r) => r.overdue).length}</Tag> : null}
          </div>
          <Table<BreakGlassReport>
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={items}
            rowClassName={(r) => (r.overdue ? 'gl-row-overdue' : r.active ? 'gl-row-active' : '')}
            columns={[
              { title: '空间', dataIndex: 'spaceName' },
              { title: '开始', dataIndex: 'startedAt', render: formatDateTime },
              { title: '时长', dataIndex: 'minutes', render: (m: number) => formatMinutes(m) },
              { title: '状态', render: (_: unknown, r) => <StatusTag r={r} /> },
              { title: '结束原因', dataIndex: 'endReason', render: (e: string | null) => (e ? (END_TEXT[e] ?? e) : '—') },
              { title: '标记', render: (_: unknown, r) => <Flags r={r} /> },
              ...(canReview
                ? [
                    { title: '理由', dataIndex: 'reason', render: (t: string | null) => <span style={{ whiteSpace: 'pre-wrap' }}>{t ?? '—'}</span> },
                    { title: '审查说明', dataIndex: 'reviewNote', render: (t: string | null) => <span style={{ whiteSpace: 'pre-wrap' }}>{t ?? '—'}</span> },
                    {
                      title: '操作',
                      render: (_: unknown, r: BreakGlassReport) => (
                        <Space size={0}>
                          <Button size="small" type="link" onClick={() => setAuditOf(r)}>
                            会话审计
                          </Button>
                          {r.overdue ? (
                            <Button size="small" type="link" danger onClick={() => setReviewing(r)}>
                              审查
                            </Button>
                          ) : null}
                        </Space>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </section>
      ))}
      {reviewing ? (
        <ReviewDialog
          r={reviewing}
          onClose={() => setReviewing(undefined)}
          onDone={() => {
            setReviewing(undefined);
            void qc.invalidateQueries({ queryKey: ['break-glass'] });
          }}
        />
      ) : null}
      <Drawer open={auditOf !== undefined} width={760} title={auditOf ? `会话审计 · ${auditOf.memberDisplayName} · ${auditOf.spaceName}` : ''} onClose={() => setAuditOf(undefined)} destroyOnHidden>
        {auditOf ? <SessionAudit id={auditOf.id} /> : null}
      </Drawer>
    </div>
  );
}
