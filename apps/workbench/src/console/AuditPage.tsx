import { useQuery } from '@tanstack/react-query';
import { Alert, Button, DatePicker, Form, Input, Space, Table, Typography } from 'antd';
import { useState } from 'react';
import { admin, type AuditEntry, type AuditQuery, type AuditVerification } from '../api/admin.ts';
import { attempt } from './shared.tsx';

const REASON: Record<string, string> = { gap: '序号缺失', 'prev-mismatch': '前序哈希不符', 'hash-mismatch': '哈希不符', 'unknown-alg': '未知算法' };

/** Spec 007 AC7: auditors filter by type, actor, session and time; verification runs on demand. */
export function AuditPage() {
  const [filter, setFilter] = useState<AuditQuery>({ limit: 50 });
  const [cursors, setCursors] = useState<number[]>([]);
  const [verification, setVerification] = useState<AuditVerification>();
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false });
  const entries = useQuery({ queryKey: ['admin', 'audit', filter], queryFn: () => admin.audit(filter) });
  const nameOf = (actor: string) => (actor === 'system' ? '系统' : (members.data?.find((m) => m.id === actor)?.displayName ?? actor.slice(0, 8)));
  const search = (v: { type?: string; actor?: string; sessionId?: string; range?: [{ toISOString(): string }, { toISOString(): string }] }) => {
    setCursors([]);
    setFilter({
      limit: 50,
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
        <Button size="small" onClick={() => void attempt(admin.verifyAudit).then((r) => r && setVerification(r))}>
          校验审计链
        </Button>
      </Space>
      {verification ? (
        verification.ok ? (
          <Alert type="success" showIcon title={`审计链完整：${verification.count} 条，链头 ${verification.head}`} style={{ marginBottom: 12 }} data-testid="verify-result" />
        ) : (
          <Alert type="error" showIcon title={`审计链在第 ${verification.seq} 条起不一致（${REASON[verification.reason ?? ''] ?? verification.reason}）`} style={{ marginBottom: 12 }} data-testid="verify-result" />
        )
      ) : null}
      <Form layout="inline" onFinish={(v) => search(v as never)} style={{ marginBottom: 12, rowGap: 8 }}>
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
      <Table<AuditEntry>
        rowKey="seq"
        size="small"
        loading={entries.isLoading}
        dataSource={rows}
        pagination={false}
        columns={[
          { title: '序号', dataIndex: 'seq', width: 80 },
          { title: '时间', dataIndex: 'at', render: (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false }) },
          { title: '类型', dataIndex: 'type', render: (t: string) => <span className="gl-mono">{t}</span> },
          { title: '操作者', dataIndex: 'actor', render: nameOf },
          { title: '对象', dataIndex: 'target', render: (t: string) => <span className="gl-mono">{t}</span> },
          { title: '载荷', dataIndex: 'payload', render: (p: string) => <span className="gl-mono">{p.length > 120 ? `${p.slice(0, 120)}…` : p}</span> },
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
    </div>
  );
}
