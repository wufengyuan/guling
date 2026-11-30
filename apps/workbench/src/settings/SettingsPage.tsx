// Spec 042 AC13 / REQ-SES-010 第 5 条, re-laid out per the DSH reference (2026-11-23): settings is a modal with sections —
// 账号, 通用设置 (space switches, the member's personal instances with "立即重启", workspace export and reset), 模型,
// 内置插件 and Agent 预设. Instance status is in Chinese; the composition hash sits under "高级". The space switches are
// read-only and derived from fields a member can read (docs review M3): local tools from the instance's capability
// policy, member installs from `me/plugins.installScopes`.
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Collapse, Descriptions, Empty, Popconfirm, Space, Switch, Tag, message } from 'antd';
import { useState, type ReactNode } from 'react';
import { ApiError, type Me } from '../api/client.ts';
import { market, type Instance } from '../api/market.ts';
import { IconBot, IconCpu, IconFile, IconSettings, IconSliders, IconUser } from '../components/icons.tsx';
import { zh } from '../i18n/zh.ts';
import { RestartControl, useMyInstances } from '../plugins/common.tsx';
import { useMyPlugins } from '../plugins/PluginsPage.tsx';
import { ModelProviders } from './ModelProviders.tsx';
import { BuiltinPlugins } from './BuiltinPlugins.tsx';
import { AgentPresets } from './AgentPresets.tsx';
import { MyMemory } from './MyMemory.tsx';
import { useElderMode } from '../shell/elderMode.ts';

const S = zh.wb.settings;
type Section = 'account' | 'general' | 'models' | 'builtin' | 'presets' | 'memory';
const ICON: Record<Section, ReactNode> = { account: <IconUser />, general: <IconSettings />, models: <IconCpu />, builtin: <IconSliders />, presets: <IconBot />, memory: <IconFile /> };
/** Spec 056 C (P1): section labels added after the shared i18n table. */
const EXTRA_LABEL: Partial<Record<Section, string>> = { memory: '我的记忆' };

/** The status of a member's instance in words; a pending plugin change wins over "运行中". */
export function instanceStatusText(i: Pick<Instance, 'status' | 'pendingComposition' | 'pendingRebuild' | 'preparation'>): string {
  if (i.preparation !== null && i.preparation !== undefined) return zh.wb.plugins.preparing(zh.wb.plugins.phase[i.preparation.phase] ?? i.preparation.phase, i.preparation.step, i.preparation.total);
  if (i.status === 'ready' && (i.pendingComposition === true || i.pendingRebuild === true)) return S.pendingText;
  return S.statusText[i.status] ?? i.status;
}

const onOff = (v: boolean | undefined) => (v === undefined ? '—' : v ? S.on : S.off);

/** Spec 057 (H-03): 长者模式 — larger type and higher contrast, kept per member in this browser. */
function ElderSwitch({ memberId }: { memberId: string }) {
  const [on, set] = useElderMode(memberId);
  return (
    <div className="gl-card" style={{ display: 'flex', alignItems: 'center', gap: 12 }} data-testid="elder-mode">
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 600 }}>长者模式</div>
        <div className="gl-meta">放大字号、加深文字与边框颜色，便于阅读。只保存在本浏览器，仅对你的账号生效。</div>
      </div>
      <Switch checked={on} onChange={set} aria-label="长者模式" data-testid="elder-switch" />
    </div>
  );
}

function General({ spaceId, memberId }: { spaceId: string; memberId: string | undefined }) {
  const qc = useQueryClient();
  const instances = useMyInstances(spaceId);
  const mine = useMyPlugins(spaceId);
  const list = instances.data ?? [];
  const policies = new Set(list.map((i) => i.capabilityPolicy).filter((p) => p !== undefined));
  const localTools = policies.size === 0 ? undefined : !policies.has('personal-no-local-tools');
  const memberInstalls = mine.data === undefined ? undefined : mine.data.installScopes?.includes('member') === true;
  const pending = list.some((i) => i.pendingComposition === true || i.pendingRebuild === true) || (mine.data?.plugins ?? []).some((p) => p.status === 'pending-restart');
  const reset = async (id: string) => {
    try {
      await market.resetWorkspace(id);
      void qc.invalidateQueries({ queryKey: ['my-instances'] });
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  return (
    <div>
      {memberId === undefined ? null : <ElderSwitch memberId={memberId} />}
      <div className="gl-card">
        <Descriptions size="small" column={1} data-testid="space-switches">
          <Descriptions.Item label={S.localTools}>{onOff(localTools)}</Descriptions.Item>
          <Descriptions.Item label={S.memberInstalls}>{onOff(memberInstalls)}</Descriptions.Item>
        </Descriptions>
      </div>
      <div className="gl-serif" style={{ margin: '4px 0 8px' }}>
        {S.instances}
      </div>
      {pending ? <Alert style={{ marginBottom: 8 }} type="warning" showIcon data-testid="settings-pending" title={S.pendingBanner} /> : null}
      {instances.isError ? <Alert type="error" showIcon title={String((instances.error as Error).message)} /> : null}
      {list.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={S.none} /> : null}
      {list.map((i) => (
        <div key={i.id} className="gl-card" data-testid="instance-item">
          <Descriptions size="small" column={2}>
            <Descriptions.Item label={S.purpose}>{zh.purpose[i.purpose ?? ''] ?? i.purpose}</Descriptions.Item>
            <Descriptions.Item label={S.status}>
              <Tag color={i.status === 'ready' && !(i.pendingComposition || i.pendingRebuild) ? 'green' : i.status === 'failed' ? 'red' : 'gold'} data-testid="instance-status">
                {instanceStatusText(i)}
              </Tag>
            </Descriptions.Item>
            <Descriptions.Item label={S.policy}>{S.policyLabel[i.capabilityPolicy ?? 'baseline'] ?? i.capabilityPolicy}</Descriptions.Item>
            <Descriptions.Item label={S.lastRebuild}>{i.lastRebuild ? `${new Date(i.lastRebuild.at).toLocaleString('zh-CN', { hour12: false })} · ${S.rebuildReason[i.lastRebuild.reason] ?? i.lastRebuild.reason}` : '—'}</Descriptions.Item>
          </Descriptions>
          <Collapse
            size="small"
            ghost
            items={[
              {
                key: 'adv',
                label: S.advanced,
                children: (
                  <Descriptions size="small" column={1}>
                    <Descriptions.Item label={S.kernel}>{i.kernelVersion}</Descriptions.Item>
                    <Descriptions.Item label={S.composition}>
                      <span className="gl-mono">{i.compositionHash ?? '—'}</span>
                    </Descriptions.Item>
                  </Descriptions>
                ),
              },
            ]}
          />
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

function Account({ me }: { me: Me | undefined }) {
  if (me === undefined) return null;
  return (
    <div className="gl-card" data-testid="settings-account">
      <Space align="center" size={12}>
        <span className="gl-avatar" style={{ width: 40, height: 40, fontSize: 16 }}>
          {[...me.member.displayName][0] ?? '·'}
        </span>
        <div>
          <div style={{ fontWeight: 600 }}>{me.member.displayName}</div>
          <div className="gl-meta">
            {S.login}：{me.member.login}
          </div>
        </div>
      </Space>
      <Descriptions size="small" column={1} style={{ marginTop: 12 }}>
        <Descriptions.Item label={S.spaces}>{me.spaces.map((s) => s.name).join('、') || '—'}</Descriptions.Item>
      </Descriptions>
    </div>
  );
}

/** Spec 055: `onAuthoring` opens an authoring session (创造模式); `onFactory` the preset drafts (absent: `factoryReason`). */
export function SettingsPage({ spaceId, me, initial = 'general', onAuthoring, onFactory, factoryReason }: { spaceId: string; me?: Me; initial?: Section; onAuthoring?: (sessionId: string) => void; onFactory?: () => void; factoryReason?: string }) {
  const [section, setSection] = useState<Section>(initial);
  const sections: Section[] = ['account', 'general', 'models', 'builtin', 'presets', 'memory'];
  return (
    <div className="gl-settings" data-testid="settings-page">
      <div className="gl-settings-nav" role="tablist" aria-label={S.title}>
        {sections.map((k) => (
          <button key={k} type="button" role="tab" aria-selected={section === k} className={`gl-nav${section === k ? ' is-active' : ''}`} onClick={() => setSection(k)} data-testid={`settings-${k}-tab`}>
            {ICON[k]}
            <span>{EXTRA_LABEL[k] ?? S.sections[k]}</span>
          </button>
        ))}
      </div>
      <div className="gl-settings-body">
        {section === 'account' ? <Account me={me} /> : null}
        {section === 'general' ? <General spaceId={spaceId} memberId={me?.member.id} /> : null}
        {section === 'models' ? <ModelProviders spaceId={spaceId} /> : null}
        {section === 'builtin' ? <BuiltinPlugins spaceId={spaceId} /> : null}
        {section === 'memory' ? <MyMemory spaceId={spaceId} {...(me ? { me } : {})} /> : null}
        {section === 'presets' ? <AgentPresets spaceId={spaceId} {...(onAuthoring ? { onAuthoring } : {})} {...(onFactory ? { onFactory } : {})} {...(factoryReason ? { factoryReason } : {})} /> : null}
      </div>
    </div>
  );
}
