import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, List, Modal, Popconfirm, Space, Switch, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { consoleApi, type PlatformEntryForTenant } from '../../api/admin-console.ts';
import { displayText } from '../../text/invisible.ts';
import { attempt, attemptOk } from '../shared.tsx';

/** AC3: "开放整个平台市场" needs the consequence acknowledged (checkbox) before it can be confirmed; skipped entries are listed. */
export function OpenAllDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: (skipped: { entryId: string; conflicts: string[] }[]) => void }) {
  const [ack, setAck] = useState(false);
  return (
    <Modal open={open} title="开放整个平台市场" onCancel={onClose} okText="确认开放" okButtonProps={{ disabled: !ack, 'data-testid': 'open-all-confirm' } as never}
      onOk={() => void attempt(() => consoleApi.openAll()).then((r) => { if (r) { onDone(r.skipped); onClose(); } })}>
      <Typography.Paragraph>之后平台市场新发布的条目对本单位全部成员可见，可被安装。</Typography.Paragraph>
      <Checkbox checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="open-all-ack">我已了解</Checkbox>
    </Modal>
  );
}

/** AC3: platform entries for the tenant — open / close each, open all with a second confirmation. */
export function PlatformOpenings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['console', 'platform-entries'], queryFn: consoleApi.platformEntries, retry: false });
  const [openAll, setOpenAll] = useState(false);
  const [skipped, setSkipped] = useState<{ entryId: string; conflicts: string[] }[]>([]);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console', 'platform-entries'] });
  if (q.isError) return <Alert type="error" showIcon title={q.error instanceof Error ? q.error.message : '读取失败'} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} />;
  const data = q.data;
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>平台市场开放</Typography.Title>
        <Typography.Text>开放整个平台市场</Typography.Text>
        {data?.openAll ? (
          <Popconfirm title="关闭后新建的组合不再包含未逐条开放的平台条目的安装，安装记录保留。确定？" onConfirm={() => void attemptOk(() => consoleApi.closeOpening(data.openAll!)).then((ok) => ok && refresh())}>
            <Switch checked aria-label="开放整个平台市场" data-testid="open-all-switch" />
          </Popconfirm>
        ) : (
          <Switch checked={false} aria-label="开放整个平台市场" onChange={() => setOpenAll(true)} data-testid="open-all-switch" />
        )}
      </Space>
      {skipped.length > 0 ? (
        <Alert type="warning" showIcon title="因冲突未开放" style={{ marginBottom: 12 }} data-testid="open-all-skipped"
          description={<List size="small" dataSource={skipped} renderItem={(s) => <List.Item>{(data?.entries.find((e) => e.entry.entryId === s.entryId)?.entry.packageName ?? s.entryId)}：{s.conflicts.join('、')}</List.Item>} />} />
      ) : null}
      <Table<PlatformEntryForTenant> rowKey={(e) => e.entry.entryId} size="small" loading={q.isLoading} dataSource={data?.entries ?? []} pagination={false} data-testid="platform-entries"
        columns={[
          { title: '标题', render: (_: unknown, e: PlatformEntryForTenant) => displayText(e.entry.title, 60) },
          { title: '说明', render: (_: unknown, e: PlatformEntryForTenant) => displayText(e.entry.description, 120) },
          { title: '最新版本', render: (_: unknown, e: PlatformEntryForTenant) => e.entry.latestVersion ?? '—' },
          { title: '开放', render: (_: unknown, e: PlatformEntryForTenant) => (e.openingId !== null ? <Tag color="green">已开放</Tag> : data?.openAll ? <Tag>经开放全部</Tag> : <Tag>未开放</Tag>) },
          { title: '被阻断的版本', render: (_: unknown, e: PlatformEntryForTenant) => e.blockedVersions.flatMap((b) => b.conflicts).join('、') || '—' },
          {
            title: '操作',
            render: (_: unknown, e: PlatformEntryForTenant) =>
              e.openingId !== null ? (
                <Popconfirm title="关闭后新建的组合不再包含该条目的安装，安装记录保留。确定？" onConfirm={() => void attemptOk(() => consoleApi.closeOpening(e.openingId!)).then((ok) => ok && refresh())}>
                  <Button size="small" data-testid={`close-${e.entry.packageName}`}>关闭</Button>
                </Popconfirm>
              ) : (
                <Button size="small" type="primary" onClick={() => void attempt(() => consoleApi.openEntry(e.entry.entryId)).then((r) => r && refresh())} data-testid={`open-${e.entry.packageName}`}>开放</Button>
              ),
          },
        ]} />
      {openAll ? <OpenAllDialog open onClose={() => setOpenAll(false)} onDone={(s) => { setSkipped(s); refresh(); }} /> : null}
    </div>
  );
}
