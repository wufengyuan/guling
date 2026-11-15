// Spec 017 AC7 / AC10: a member requests temporary access to another space, and sees, withdraws or relinquishes
// their own requests. The reason is L3 free text: request body only, never in a URL or a log.
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Empty, Form, Input, Modal, Popconfirm, Radio, Select, Space, Tag, message } from 'antd';
import { useState } from 'react';
import { ApiError, api, type SpaceGrant } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';
import { REASON_MAX, REASON_MIN } from './BreakGlass.tsx';
import { formatDateTime, formatMinutes, formatUntil, useNow } from './time.ts';

/** Design: presets of 1 / 4 / 8 / 24 / 72 hours (the API accepts 15 min – 72 h). */
export const GRANT_DURATIONS = [60, 240, 480, 1440, 4320] as const;
const STATUS_COLOR: Record<string, string> = { pending: 'gold', approved: 'green', rejected: 'default', ended: 'default' };

export const MY_GRANTS_KEY = ['space-grants', 'mine'] as const;

function MyGrants({ onChanged }: { onChanged(): void }) {
  const grants = useQuery({ queryKey: MY_GRANTS_KEY, queryFn: () => api.spaceGrants('mine') });
  const now = useNow(30_000);
  const end = async (g: SpaceGrant) => {
    try {
      await api.revokeGrant(g.id);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      onChanged();
    }
  };
  const rows = grants.data ?? [];
  if (rows.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.grant.noneMine} />;
  return (
    <div role="list" aria-label={zh.grant.mine}>
      {rows.map((g) => (
        <div key={g.id} role="listitem" className="gl-step" style={{ flexWrap: 'wrap' }} data-testid="my-grant">
          <strong>{g.spaceName}</strong>
          <Tag color={STATUS_COLOR[g.status]}>{g.status === 'ended' && g.endReason ? zh.grant.endReason[g.endReason] : zh.grant.status[g.status]}</Tag>
          <span className="gl-meta">
            {g.status === 'approved' && g.expiresAt
              ? `至 ${formatUntil(g.expiresAt, now)}${g.roles ? ` · ${g.roles.join('、')}` : ''}`
              : g.status === 'pending'
                ? `申请 ${formatMinutes(g.durationMinutes)} · 提交于 ${formatDateTime(g.requestedAt)}`
                : formatDateTime(g.endedAt ?? g.decidedAt ?? g.requestedAt)}
          </span>
          {g.status === 'pending' || g.status === 'approved' ? (
            <Popconfirm title={g.status === 'pending' ? '撤回该申请？' : '放弃该授权？该空间中您的会话将被关闭'} onConfirm={() => void end(g)}>
              <Button size="small" type="link" danger style={{ marginLeft: 'auto' }}>
                {g.status === 'pending' ? zh.grant.withdraw : zh.grant.relinquish}
              </Button>
            </Popconfirm>
          ) : null}
        </div>
      ))}
    </div>
  );
}

export function SpaceGrantDialog(props: { open: boolean; onClose(): void; onChanged(): void }) {
  const spaces = useQuery({ queryKey: ['space-grants', 'spaces'], queryFn: api.grantableSpaces, enabled: props.open });
  const [spaceId, setSpaceId] = useState<string>();
  const [reason, setReason] = useState('');
  const [duration, setDuration] = useState<number>(GRANT_DURATIONS[0]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const trimmed = reason.trim();
  const valid = spaceId !== undefined && trimmed.length >= REASON_MIN && trimmed.length <= REASON_MAX;
  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.requestGrant(spaceId, trimmed, duration);
      setReason('');
      setSpaceId(undefined);
      void message.success('申请已提交，等待该空间负责人审批');
      props.onChanged();
    } catch (e) {
      // 404 / 409 / 400 `reason-has-identifier` / 503: the server's message, which never echoes the reason.
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={props.open} title={<span className="gl-serif">{zh.grant.title}</span>} footer={null} onCancel={props.onClose} destroyOnHidden width={560}>
      <Form layout="vertical">
        <Form.Item label={zh.grant.space} htmlFor="grant-space" required>
          <Select
            id="grant-space"
            aria-label={zh.grant.space}
            value={spaceId}
            onChange={setSpaceId}
            loading={spaces.isLoading}
            notFoundContent={zh.grant.noSpaces}
            options={(spaces.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
          />
        </Form.Item>
        <Form.Item label={zh.grant.reason} htmlFor="grant-reason" extra={zh.grant.reasonHint} required>
          <Input.TextArea id="grant-reason" value={reason} maxLength={REASON_MAX} showCount autoSize={{ minRows: 2, maxRows: 5 }} onChange={(e) => setReason(e.target.value)} />
        </Form.Item>
        <Form.Item label={zh.grant.duration}>
          <Radio.Group value={duration} onChange={(e) => setDuration(e.target.value as number)}>
            {GRANT_DURATIONS.map((m) => (
              <Radio.Button key={m} value={m}>
                {formatMinutes(m)}
              </Radio.Button>
            ))}
          </Radio.Group>
        </Form.Item>
        {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} data-testid="grant-error" /> : null}
        <Space>
          <Button type="primary" disabled={!valid} loading={busy} onClick={() => void submit()}>
            {zh.grant.submit}
          </Button>
        </Space>
      </Form>
      <div className="gl-serif" style={{ margin: '20px 0 6px', color: 'var(--ink)' }}>
        {zh.grant.mine}
      </div>
      <MyGrants onChanged={props.onChanged} />
    </Modal>
  );
}
