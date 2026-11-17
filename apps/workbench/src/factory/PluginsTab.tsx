// Spec 038 (REQ-FAC-004): the author's connector plugins in the Agent factory — create, upload a `.gplugin.json`
// source bundle (pnpm plugin:pack), check results, start a trial session, submit with the synthetic-data declaration.
// Only the author's own plugins and drafts are ever returned by the server.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Descriptions, Empty, Form, Input, List, Space, Table, Tag, Typography, Upload, message } from 'antd';
import { useState } from 'react';
import { ApiError, api, type Plugin, type PluginBundle, type PluginDraft, type Purpose, type Session } from '../api/client.ts';

const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, ...e.details].join('\n') : String(e));

export const CHECK_STATUS: Record<PluginDraft['check']['status'], { label: string; color: string }> = {
  unchecked: { label: '未检查', color: 'default' },
  checking: { label: '检查中', color: 'processing' },
  passed: { label: '检查通过', color: 'green' },
  failed: { label: '检查未通过', color: 'red' },
};

/** Problems, advisories and the manifest of a check (fixed texts from the server; never plugin output). */
export function CheckResult({ check }: { check: PluginDraft['check'] }) {
  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Space>
        <Tag color={CHECK_STATUS[check.status].color} data-testid="plugin-check-status">
          {CHECK_STATUS[check.status].label}
        </Tag>
        {check.status !== 'unchecked' && !check.current ? <Tag color="orange">源码包已变化，需重新检查</Tag> : null}
      </Space>
      {check.problems.length > 0 ? (
        <Alert type="error" showIcon title="问题" description={check.problems.map((p) => `${p.tool ? `${p.tool}：` : ''}${p.message}（${p.code}）`).join('\n')} />
      ) : null}
      {check.advisories.length > 0 ? <Alert type="warning" showIcon title="提示项（审核人会看到）" description={check.advisories.map((a) => `${a.file}:${a.line} ${a.message}`).join('\n')} /> : null}
      {check.manifest.length > 0 ? (
        <Table
          size="small"
          pagination={false}
          rowKey="name"
          dataSource={check.manifest}
          columns={[
            { title: '工具', dataIndex: 'busName' },
            { title: '标题', dataIndex: 'title' },
            { title: '级别', dataIndex: 'level' },
          ]}
        />
      ) : null}
    </Space>
  );
}

async function readBundle(file: File): Promise<PluginBundle> {
  const text = await file.text();
  return JSON.parse(text) as PluginBundle;
}

export function PluginsTab(props: { spaceId: string; defaultPurpose: Purpose; onTrial(s: Session): void }) {
  const qc = useQueryClient();
  const plugins = useQuery({ queryKey: ['plugins', props.spaceId], queryFn: () => api.plugins(props.spaceId) });
  const mine = (plugins.data ?? []).filter((p) => p.mine);
  const [selected, setSelected] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [declared, setDeclared] = useState(false);
  const plugin: Plugin | undefined = mine.find((p) => p.id === selected);
  const draft = useQuery({ queryKey: ['plugin-draft', props.spaceId, selected], queryFn: () => api.pluginDraft(props.spaceId, selected!), enabled: selected !== undefined, retry: false });
  const [form] = Form.useForm<{ name: string; title: string; description?: string }>();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['plugins', props.spaceId] });
    void qc.invalidateQueries({ queryKey: ['plugin-draft', props.spaceId, selected] });
  };
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) void message.success(ok);
    } catch (e) {
      void message.error(errorText(e));
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const d = draft.data;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '280px 1fr', gap: 16, padding: 16, minHeight: 0 }}>
      <div>
        <Space style={{ marginBottom: 8 }}>
          <Typography.Text strong>我的插件</Typography.Text>
          <Button size="small" data-testid="plugin-new" onClick={() => (setCreating(true), setSelected(undefined))}>
            新建插件
          </Button>
        </Space>
        <List
          size="small"
          bordered
          dataSource={mine}
          locale={{ emptyText: '还没有插件' }}
          renderItem={(p) => (
            <List.Item style={{ cursor: 'pointer', background: p.id === selected ? 'rgba(0,0,0,0.04)' : undefined }} onClick={() => (setSelected(p.id), setCreating(false), setDeclared(false))} data-testid={`plugin-item-${p.name}`}>
              <Space orientation="vertical" size={0}>
                <Typography.Text>{p.name}</Typography.Text>
                <Space size={4}>
                  {p.draftState === 'submitted' ? <Tag color="gold">待审核</Tag> : <Tag color="blue">草稿</Tag>}
                  {p.currentVersion ? <Tag color="green">已发布 v{p.currentVersion.version}</Tag> : null}
                </Space>
              </Space>
            </List.Item>
          )}
        />
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, fontSize: 12 }}>
          本机开发：pnpm plugin:new → pnpm plugin:try → pnpm plugin:pack，再上传生成的 .gplugin.json。源码与数据只能是合成或参考数据。
        </Typography.Paragraph>
      </div>
      <div style={{ minWidth: 0 }}>
        {creating ? (
          <Form
            form={form}
            layout="vertical"
            style={{ maxWidth: 480 }}
            onFinish={(v) =>
              void run(async () => {
                const p = await api.createPlugin(props.spaceId, v);
                setCreating(false);
                setSelected(p.id);
              }, '已新建插件')
            }
          >
            <Form.Item name="name" label="名称（p- 开头，小写字母、数字、连字符）" rules={[{ required: true, pattern: /^p-[a-z][a-z0-9-]{1,28}$/, message: '名称须为 p- 加小写字母、数字或连字符' }]}>
              <Input data-testid="plugin-name" placeholder="p-bmi" />
            </Form.Item>
            <Form.Item name="title" label="标题" rules={[{ required: true, max: 40 }]}>
              <Input data-testid="plugin-title" />
            </Form.Item>
            <Form.Item name="description" label="描述" rules={[{ max: 200 }]}>
              <Input.TextArea rows={2} />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={busy} data-testid="plugin-create">
              新建
            </Button>
          </Form>
        ) : plugin === undefined ? (
          <Empty description="选择或新建一个插件" />
        ) : d === undefined ? null : (
          <Space orientation="vertical" style={{ width: '100%' }}>
            <Descriptions size="small" column={2} bordered>
              <Descriptions.Item label="插件">{plugin.name}</Descriptions.Item>
              <Descriptions.Item label="状态">{d.state === 'submitted' ? '待审核' : '编辑中'}</Descriptions.Item>
              <Descriptions.Item label="源码包">{d.bundleHash === null ? '尚未上传' : `${d.files} 个文件，${d.bytes} 字节`}</Descriptions.Item>
              <Descriptions.Item label="杂凑">
                <Typography.Text code>{d.bundleHash?.slice(0, 16) ?? '—'}</Typography.Text>
              </Descriptions.Item>
              {d.reviewNote ? <Descriptions.Item label="退回意见" span={2}>{d.reviewNote}</Descriptions.Item> : null}
            </Descriptions>
            <Space wrap>
              <Upload
                accept=".json"
                showUploadList={false}
                disabled={d.state !== 'editing' || busy}
                beforeUpload={(file) => {
                  void run(async () => api.putPluginDraft(props.spaceId, plugin.id, await readBundle(file)), '已上传源码包');
                  return false;
                }}
              >
                <Button disabled={d.state !== 'editing'} data-testid="plugin-upload">
                  上传源码包
                </Button>
              </Upload>
              <Button disabled={d.bundleHash === null || d.state !== 'editing'} loading={busy} data-testid="plugin-check" onClick={() => void run(() => api.checkPluginDraft(props.spaceId, plugin.id), '检查完成')}>
                检查
              </Button>
              <Button
                disabled={d.check.status !== 'passed' || !d.check.current}
                loading={busy}
                data-testid="plugin-trial"
                onClick={() => void run(async () => props.onTrial(await api.createSession(props.spaceId, props.defaultPurpose, { pluginDraftIds: [plugin.id] })), '试跑会话已创建')}
              >
                开始试跑
              </Button>
              {d.state === 'editing' ? (
                <>
                  <Checkbox checked={declared} onChange={(e) => setDeclared(e.target.checked)} data-testid="plugin-declare">
                    我声明源码包只含合成或参考数据
                  </Checkbox>
                  <Button type="primary" disabled={!declared || d.check.status !== 'passed' || !d.check.current} loading={busy} data-testid="plugin-submit" onClick={() => void run(() => api.submitPluginDraft(props.spaceId, plugin.id, d.bundleHash!), '已提交审核')}>
                    提交审核
                  </Button>
                </>
              ) : (
                <Button onClick={() => void run(() => api.withdrawPluginDraft(props.spaceId, plugin.id), '已撤回')}>撤回</Button>
              )}
            </Space>
            <CheckResult check={d.check} />
          </Space>
        )}
      </div>
    </div>
  );
}
