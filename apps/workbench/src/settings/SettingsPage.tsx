// Spec 042 AC13 / REQ-SES-010 第 5 条: the member's personal instances in the current space with "立即重启", workspace export
// and reset (existing interfaces). The space switches are shown read-only and derived from fields a member can read
// (docs review M3): local tools from the instance's capability policy, member installs from `me/plugins.installScopes`.
import { Alert, Button, Descriptions, Empty, Popconfirm, Space, Tag, message } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/client.ts';
import { market } from '../api/market.ts';
import { zh } from '../i18n/zh.ts';
import { RestartControl, useMyInstances } from '../plugins/common.tsx';
import { useMyPlugins } from '../plugins/PluginsPage.tsx';

const S = zh.wb.settings;

export function SettingsPage({ spaceId }: { spaceId: string }) {
  const qc = useQueryClient();
  const instances = useMyInstances(spaceId);
  const mine = useMyPlugins(spaceId);
  const list = instances.data ?? [];
  const policies = new Set(list.map((i) => i.capabilityPolicy).filter((p) => p !== undefined));
  const localTools = policies.size === 0 ? undefined : !policies.has('personal-no-local-tools');
  const memberInstalls = mine.data === undefined ? undefined : mine.data.installScopes?.includes('member') === true;
  const reset = async (id: string) => {
    try {
      await market.resetWorkspace(id);
      void qc.invalidateQueries({ queryKey: ['my-instances'] });
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  const onOff = (v: boolean | undefined) => (v === undefined ? '—' : v ? S.on : S.off);
  return (
    <div style={{ padding: 16, overflow: 'auto', height: '100%' }} data-testid="settings-page">
      <div className="gl-serif" style={{ fontSize: 18, marginBottom: 12 }}>
        {S.title}
      </div>
      <Descriptions size="small" column={1} data-testid="space-switches">
        <Descriptions.Item label={S.localTools}>{onOff(localTools)}</Descriptions.Item>
        <Descriptions.Item label={S.memberInstalls}>{onOff(memberInstalls)}</Descriptions.Item>
      </Descriptions>
      <div className="gl-serif" style={{ margin: '12px 0 6px' }}>
        {S.instances}
      </div>
      {instances.isError ? <Alert type="error" showIcon title={String((instances.error as Error).message)} /> : null}
      {list.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={S.none} /> : null}
      {list.map((i) => (
        <div key={i.id} className="gl-todo" data-testid="instance-item">
          <Descriptions size="small" column={2}>
            <Descriptions.Item label={S.purpose}>{zh.purpose[i.purpose ?? ''] ?? i.purpose}</Descriptions.Item>
            <Descriptions.Item label={S.status}>
              <Tag>{i.status}</Tag>
            </Descriptions.Item>
            <Descriptions.Item label={S.kernel}>{i.kernelVersion}</Descriptions.Item>
            <Descriptions.Item label={S.policy}>{S.policyLabel[i.capabilityPolicy ?? 'baseline'] ?? i.capabilityPolicy}</Descriptions.Item>
            <Descriptions.Item label={S.composition}>
              <span className="gl-mono">{i.compositionHash ?? '—'}</span>
            </Descriptions.Item>
            <Descriptions.Item label={S.lastRebuild}>{i.lastRebuild ? `${new Date(i.lastRebuild.at).toLocaleString('zh-CN', { hour12: false })} · ${i.lastRebuild.reason}` : '—'}</Descriptions.Item>
          </Descriptions>
          <Space wrap>
            <Button size="small" href={market.exportUrl(i.id)}>
              {S.export}
            </Button>
            <Popconfirm title={S.resetConfirm} onConfirm={() => void reset(i.id)} okText={S.reset} cancelText={zh.cancel}>
              <Button size="small" danger>
                {S.reset}
              </Button>
            </Popconfirm>
          </Space>
        </div>
      ))}
      <div style={{ marginTop: 8 }}>
        <RestartControl spaceId={spaceId} compact />
      </div>
    </div>
  );
}
