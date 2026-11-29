import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, InputNumber, Modal, Radio, Space, Typography, message } from 'antd';
import { useState } from 'react';
import { admin, type TenantRetention } from '../api/admin.ts';
import { ApiError } from '../api/client.ts';
import { formatDateTime } from '../components/time.ts';
import { attempt } from './shared.tsx';

export const MIN_RETENTION_DAYS = 186;
export const MAX_RETENTION_DAYS = 3650;

const describeDays = (days: number | null) => (days === null ? '不清理（永久保留）' : `保留 ${days} 天`);

/**
 * A pending shortening (spec 018 AC10), also shown in the audit page's archive area. 2026-11-29: once the shortening is
 * withdrawn (set back to the original value or longer) nothing is pending, so the notice goes away. The cooling period
 * itself stays, as AC10 says ("延长（含改回 null）立即生效，不改变已有冷静期"): one quiet line says purges remain paused
 * until it ends.
 */
export function RetentionPending({ pendingDays, purgeNotBefore, now }: { pendingDays: number | null; purgeNotBefore: string | null; now?: number }) {
  const [shownAt] = useState(() => Date.now());
  if (pendingDays === null) {
    if (purgeNotBefore === null || !(Date.parse(purgeNotBefore) > (now ?? shownAt))) return null;
    return (
      <p className="gl-meta" data-testid="retention-cooling-only">
        待生效的缩短已撤销；冷静期不因撤销而提前结束，{formatDateTime(purgeNotBefore)} 前本租户暂不清理任何会话。
      </p>
    );
  }
  return (
    <Alert
      type="info"
      showIcon
      data-testid="retention-pending"
      style={{ marginBottom: 12 }}
      title={`待生效的保留期缩短：${pendingDays} 天，冷静期至 ${formatDateTime(purgeNotBefore)}；冷静期内本租户不清理任何会话`}
    />
  );
}

/**
 * Spec 018 AC10: session retention. Tenant admins edit; auditors read. Enabling (from "never") or shortening asks
 * first: 7-day cooling period, and the legal written confirmation is a prerequisite.
 */
export function RetentionSetting({ canEdit, hidePending = false }: { canEdit: boolean; hidePending?: boolean }) {
  const qc = useQueryClient();
  const retention = useQuery({ queryKey: ['admin', 'retention'], queryFn: admin.retention });
  const [mode, setMode] = useState<'off' | 'days'>();
  const [days, setDays] = useState<number | null>();
  const [confirming, setConfirming] = useState<number>();
  const [saving, setSaving] = useState(false);
  if (retention.isError) {
    return <Alert type="error" showIcon data-testid="retention-error" title={retention.error instanceof ApiError ? retention.error.message : String(retention.error)} />;
  }
  const data: TenantRetention | undefined = retention.data;
  const current = data?.sessionRetentionDays ?? null;
  const shownMode = mode ?? (current === null ? 'off' : 'days');
  const shownDays = days === undefined ? current : days;
  // undefined = "by days" chosen but no number entered yet.
  const next = shownMode === 'off' ? null : (shownDays ?? undefined);
  const valid = next === null || (next !== undefined && Number.isInteger(next) && next >= MIN_RETENTION_DAYS && next <= MAX_RETENTION_DAYS);
  const save = async (value: number | null) => {
    setSaving(true);
    const saved = await attempt(() => admin.setRetention(value));
    setSaving(false);
    setConfirming(undefined);
    if (!saved) return;
    void message.success('已保存');
    setMode(undefined);
    setDays(undefined);
    qc.setQueryData(['admin', 'retention'], saved);
    void qc.invalidateQueries({ queryKey: ['admin', 'audit', 'archive'] });
  };
  const request = () => {
    if (!valid || next === undefined) return;
    // Enabling from "never" counts as shortening (spec 018 AC10).
    if (next !== null && (current === null || next < current)) setConfirming(next);
    else void save(next);
  };
  return (
    <div data-testid="retention-setting">
      <Typography.Title level={5} style={{ marginTop: 0 }}>
        会话保留期
      </Typography.Title>
      <p data-testid="retention-current">当前：{data ? describeDays(current) : '读取中…'}</p>
      {data && !hidePending ? <RetentionPending pendingDays={data.pendingDays} purgeNotBefore={data.purgeNotBefore} /> : null}
      <p className="gl-meta">
        保留期为会话结束后保留的天数（{MIN_RETENTION_DAYS}–{MAX_RETENTION_DAYS} 天）。到期且已签名归档的会话由系统清理，审计记录与检查点不删除。
      </p>
      {canEdit ? (
        <Space wrap>
          <Radio.Group
            aria-label="会话保留期"
            value={shownMode}
            disabled={!data}
            onChange={(e) => setMode(e.target.value as 'off' | 'days')}
            options={[
              { value: 'off', label: '不清理（永久保留）' },
              { value: 'days', label: '按天数清理' },
            ]}
          />
          <InputNumber
            aria-label="保留天数"
            min={MIN_RETENTION_DAYS}
            max={MAX_RETENTION_DAYS}
            precision={0}
            placeholder={`${MIN_RETENTION_DAYS}–${MAX_RETENTION_DAYS}`}
            disabled={!data || shownMode === 'off'}
            value={shownMode === 'off' ? null : shownDays}
            onChange={(v) => setDays(typeof v === 'number' ? v : null)}
            suffix="天"
          />
          <Button type="primary" disabled={!data || !valid || saving} onClick={request}>
            保存保留期
          </Button>
        </Space>
      ) : (
        <p className="gl-meta" data-testid="retention-readonly">
          只读：会话保留期由租户管理员设置。
        </p>
      )}
      <Modal
        open={confirming !== undefined}
        title="确认启用或缩短会话保留期"
        okText="确认保存"
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => confirming !== undefined && void save(confirming)}
        onCancel={() => setConfirming(undefined)}
      >
        <p>启用会话清理前须取得法务对保留期的书面确认。</p>
        <p>
          保存后新保留期（{confirming} 天）有 7 天冷静期：冷静期内本租户不清理任何会话；期满后，结束超过 {confirming} 天且已归档的会话将被永久删除，不可恢复（审计记录保留）。
        </p>
      </Modal>
    </div>
  );
}
