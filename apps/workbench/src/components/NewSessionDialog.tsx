import { useQuery } from '@tanstack/react-query';
import { Alert, Collapse, Form, Modal, Radio, Select, Space, Tag, Typography } from 'antd';
import { useState } from 'react';
import { api, type PresetSummary, type Purpose, type Session } from '../api/client.ts';
import { agentSettingsApi, agentSettingsKey } from '../api/agent-settings.ts';
import { zh } from '../i18n/zh.ts';
import { useCreateSession } from '../shell/useCreateSession.ts';

/** Model tag: in-domain or possibly leaving the domain (spec 036 AC11). */
function ModelTags({ p }: { p: PresetSummary }) {
  const models = [p.routes.orchestrator, ...(p.routes.executor ? [p.routes.executor] : [])];
  return (
    <Space size={4} wrap>
      {models.map((m) => (
        <Tag key={m.name} color={m.egress ? 'orange' : 'green'}>
          {m.name} · {m.egress ? zh.preset.mayEgress : zh.preset.inDomain}
        </Tag>
      ))}
    </Space>
  );
}

/**
 * AC4 + spec 017 AC1: purpose defaults to the space's configured `defaultPurpose` and stays required. Spec 036 AC11: the
 * space's published presets are listed after "默认" (unavailable ones greyed out with the reason); the selected one shows
 * its description, models and full instructions as plain text. "默认" sends no preset. Mount it per opening so the
 * default follows the current space.
 */
export function NewSessionDialog(props: { open: boolean; spaceId: string; defaultPurpose: Purpose; onCreated(s: Session): void; onCancel(): void }) {
  const [purpose, setPurpose] = useState<Purpose>(props.defaultPurpose);
  // Spec 055: the member's default preset (设置 › Agent 预设) is preselected; "默认" is then sent explicitly.
  const settings = useQuery({ queryKey: agentSettingsKey(props.spaceId), queryFn: () => agentSettingsApi.get(props.spaceId), retry: false });
  const memberDefault = settings.data?.defaultPreset.startsWith('preset:') === true ? settings.data.defaultPreset.slice('preset:'.length) : 'default';
  const [chosen, setPreset] = useState<string>();
  const preset = chosen ?? memberDefault;
  // Spec 042 2026-11-23 (P0-3): the create call may first apply plugin changes to the personal instance; progress shown.
  const creation = useCreateSession(props.spaceId);
  const presets = useQuery({ queryKey: ['space-presets', props.spaceId], queryFn: () => api.spacePresets(props.spaceId), retry: false });
  // Spec 038 AC6: the author's checked draft plugins can be bound (trial session, at most 3).
  const plugins = useQuery({ queryKey: ['plugins', props.spaceId], queryFn: () => api.plugins(props.spaceId), retry: false });
  const draftPlugins = (plugins.data ?? []).filter((p) => p.mine && p.status !== 'retired');
  const [pluginIds, setPluginIds] = useState<string[]>([]);
  const list = presets.data ?? [];
  const selected = list.find((p) => p.name === preset);
  const submit = async () => {
    // "默认" over a custom member default must be explicit; otherwise no preset (the server applies the member's default).
    const s = await creation.create(purpose, { ...(preset === 'default' && memberDefault === 'default' ? {} : { preset }), pluginDraftIds: pluginIds });
    if (s !== undefined) props.onCreated(s);
  };
  const options = presets.isError
    ? [{ value: 'default', label: zh.presetDefault }]
    : (list.length > 0 ? list : [{ name: 'default', title: zh.presetDefault, revision: null, available: true } as PresetSummary]).map((p) => ({
        value: p.name,
        label: p.name === 'default' ? zh.presetDefault : zh.preset.option(p.title, p.revision ?? null),
        disabled: !p.available,
        title: p.available ? undefined : zh.preset.unavailable[p.unavailableReason ?? ''],
      }));
  return (
    <Modal open={props.open} title={<span className="gl-serif">{zh.newSession}</span>} okText={zh.create} cancelText={zh.cancel} confirmLoading={creation.busy} onOk={() => void submit()} onCancel={props.onCancel} destroyOnHidden>
      <Form layout="vertical">
        <Form.Item label={zh.purposeLabel} required>
          <Radio.Group value={purpose} onChange={(e) => setPurpose(e.target.value as Purpose)}>
            {(['clinical', 'qc_audit', 'research'] as const).map((p) => (
              <Radio.Button key={p} value={p}>
                {zh.purpose[p]}
              </Radio.Button>
            ))}
          </Radio.Group>
        </Form.Item>
        <Form.Item label={zh.preset.label}>
          <Select aria-label={zh.preset.label} data-testid="preset-select" value={preset} onChange={setPreset} options={options} />
        </Form.Item>
        {draftPlugins.length > 0 ? (
          <Form.Item label="试跑草稿插件（试跑会话：写操作不执行）">
            <Select
              mode="multiple"
              maxCount={3}
              aria-label="试跑草稿插件"
              data-testid="plugin-draft-select"
              value={pluginIds}
              onChange={setPluginIds}
              options={draftPlugins.map((p) => ({ value: p.id, label: `${p.name}（草稿）` }))}
            />
          </Form.Item>
        ) : null}
        {presets.isError ? <Alert type="warning" showIcon title={zh.preset.listUnavailable} data-testid="preset-list-failed" /> : null}
        {selected && selected.name !== 'default' ? (
          <div data-testid="preset-details">
            {selected.description ? <Typography.Paragraph style={{ marginBottom: 6 }}>{selected.description}</Typography.Paragraph> : null}
            <ModelTags p={selected} />
            {!selected.available ? <Alert type="info" showIcon style={{ marginTop: 6 }} title={zh.preset.unavailable[selected.unavailableReason ?? '']} /> : null}
            <Collapse
              size="small"
              style={{ marginTop: 8 }}
              items={[
                {
                  key: 'instructions',
                  label: zh.preset.viewInstructions,
                  // Plain text only (arc42 8.7a): never rendered as Markdown or HTML.
                  children: (
                    <pre data-testid="preset-instructions" style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' }}>
                      {selected.instructions}
                    </pre>
                  ),
                },
              ]}
            />
          </div>
        ) : null}
      </Form>
      {creation.progress !== undefined ? <Alert type="info" showIcon title={creation.progress} data-testid="create-progress" /> : null}
      {creation.error ? <Alert type="error" showIcon title={creation.error} /> : null}
    </Modal>
  );
}
