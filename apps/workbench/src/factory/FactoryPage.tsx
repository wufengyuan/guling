// Spec 036 AC2 / AC6 / AC8: the author's own drafts (only theirs are ever returned), editor, check, trial, submit.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Empty, Form, Input, List, Popconfirm, Select, Space, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { ApiError, api, type PresetCheckIssue, type PresetContent, type PresetDraft, type Purpose, type Session } from '../api/client.ts';

const STATUS: Record<PresetDraft['status'], { label: string; color: string }> = {
  editing: { label: '编辑中', color: 'blue' },
  submitted: { label: '待审核', color: 'gold' },
  published: { label: '已发布', color: 'green' },
};

interface Values {
  name?: string;
  title: string;
  description?: string;
  instructions?: string;
  tools?: string[];
  orchestrator?: string;
  executor?: string;
}

const contentOf = (v: Values): PresetContent => ({
  title: v.title ?? '',
  description: v.description ?? '',
  instructions: v.instructions ?? '',
  tools: v.tools ?? [],
  routes: { ...(v.orchestrator ? { orchestrator: v.orchestrator } : {}), ...(v.executor ? { executor: v.executor } : {}) },
});
const bytes = (s: string | undefined) => new TextEncoder().encode(s ?? '').length;
const errorText = (e: unknown) => (e instanceof ApiError ? [e.message, ...e.details].join('\n') : String(e));

export function FactoryPage(props: { spaceId: string; defaultPurpose: Purpose; onTrial(s: Session): void }) {
  const qc = useQueryClient();
  const drafts = useQuery({ queryKey: ['preset-drafts', props.spaceId], queryFn: () => api.presetDrafts(props.spaceId) });
  const [selected, setSelected] = useState<string | 'new'>();
  const [issues, setIssues] = useState<PresetCheckIssue[]>();
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm<Values>();
  const instructions = Form.useWatch('instructions', form);
  const draft = drafts.data?.find((d) => d.id === selected);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['preset-drafts', props.spaceId] });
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
  const open = (d: PresetDraft | 'new') => {
    setIssues(undefined);
    setSelected(d === 'new' ? 'new' : d.id);
    form.setFieldsValue(
      d === 'new'
        ? { name: '', title: '', description: '', instructions: '', tools: [], orchestrator: '', executor: '' }
        : { name: d.name ?? '', title: d.content.title, description: d.content.description, instructions: d.content.instructions, tools: d.content.tools, orchestrator: d.content.routes.orchestrator ?? '', executor: d.content.routes.executor ?? '' },
    );
  };
  const save = () =>
    run(async () => {
      const v = await form.validateFields();
      if (selected === 'new') {
        const created = await api.createPresetDraft({ spaceId: props.spaceId, name: v.name ?? '', content: contentOf(v) });
        setSelected(created.id);
      } else if (draft) await api.replacePresetDraft(draft.id, contentOf(v));
    }, '已保存');
  const editable = selected === 'new' || draft?.status === 'editing';
  return (
    <div style={{ display: 'flex', gap: 16, padding: 16, height: '100%', overflow: 'auto' }} data-testid="factory-page">
      <div style={{ width: 280 }}>
        <Space style={{ marginBottom: 8 }}>
          <span className="gl-serif">我的草稿</span>
          <Button size="small" type="primary" onClick={() => open('new')}>
            新建草稿
          </Button>
        </Space>
        <Alert type="info" showIcon style={{ marginBottom: 8 }} title="草稿只有你自己能看到；试跑按你本人的权限读取真实数据，写操作不执行。不想用真实数据时请在合成空间中试跑。" />
        <List
          dataSource={drafts.data ?? []}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有草稿" /> }}
          renderItem={(d) => (
            <List.Item data-testid="draft-item" style={{ cursor: 'pointer', background: d.id === selected ? 'var(--paper-2, #f4f1ea)' : undefined }} onClick={() => open(d)}>
              <Space>
                <span>{d.content.title}</span>
                <Tag color={STATUS[d.status].color}>{STATUS[d.status].label}</Tag>
              </Space>
            </List.Item>
          )}
        />
      </div>
      <div style={{ flex: 1, maxWidth: 760 }}>
        {selected === undefined ? (
          <Empty description="选择或新建一个草稿" />
        ) : (
          <>
            {draft?.reviewNote ? <Alert type="warning" showIcon style={{ marginBottom: 8 }} title={`审核退回：${draft.reviewNote}`} /> : null}
            <Form form={form} layout="vertical" disabled={!editable}>
              {selected === 'new' ? (
                <Form.Item label="名称（小写字母、数字、- 与 _；批准时查重）" name="name" rules={[{ required: true, pattern: /^[a-z0-9][a-z0-9_-]{0,47}$/, message: '名称格式不正确' }]}>
                  <Input aria-label="名称" />
                </Form.Item>
              ) : null}
              <Form.Item label="标题" name="title" rules={[{ required: true, max: 40 }]}>
                <Input aria-label="标题" />
              </Form.Item>
              <Form.Item label="描述" name="description" rules={[{ max: 200 }]}>
                <Input aria-label="描述" />
              </Form.Item>
              <Form.Item label={`角色说明（${bytes(instructions)} / 8192 字节；说明不是安全边界，工具、数据与写操作由平台控制）`} name="instructions">
                <Input.TextArea aria-label="角色说明" rows={8} />
              </Form.Item>
              <Form.Item label="工具（必须是本空间已开放的工具总线名，保存时检查）" name="tools">
                <Select aria-label="工具" mode="tags" tokenSeparators={[',', ' ']} />
              </Form.Item>
              <Space>
                <Form.Item label="编排模型（空 = 空间默认）" name="orchestrator">
                  <Input aria-label="编排模型" />
                </Form.Item>
                <Form.Item label="执行模型（空 = 空间默认）" name="executor">
                  <Input aria-label="执行模型" />
                </Form.Item>
              </Space>
            </Form>
            <Space wrap>
              <Button type="primary" disabled={!editable || busy} onClick={() => void save()}>
                保存
              </Button>
              {draft ? (
                <>
                  <Button disabled={busy} onClick={() => void run(async () => setIssues(await api.checkPresetDraft(draft.id)))}>
                    检查
                  </Button>
                  <Button disabled={busy || draft.status === 'published'} onClick={() => void run(async () => props.onTrial(await api.createSession(props.spaceId, props.defaultPurpose, { presetDraftId: draft.id })))}>
                    试跑
                  </Button>
                  {draft.status === 'editing' ? (
                    <Button disabled={busy} onClick={() => void run(() => api.submitPresetDraft(draft.id, draft.contentHash), '已提交审核')}>
                      提交审核
                    </Button>
                  ) : null}
                  {draft.status === 'submitted' ? (
                    <Button disabled={busy} onClick={() => void run(() => api.withdrawPresetDraft(draft.id), '已撤回')}>
                      撤回
                    </Button>
                  ) : null}
                  {draft.status !== 'published' ? (
                    <Popconfirm title="删除草稿？使用它的试跑会话会被结束" onConfirm={() => void run(async () => (await api.deletePresetDraft(draft.id), setSelected(undefined)), '已删除')}>
                      <Button danger disabled={busy}>
                        删除
                      </Button>
                    </Popconfirm>
                  ) : null}
                </>
              ) : null}
            </Space>
            {issues ? (
              issues.length === 0 ? (
                <Alert type="success" showIcon style={{ marginTop: 8 }} title="检查通过" data-testid="check-result" />
              ) : (
                <Alert type="error" showIcon style={{ marginTop: 8 }} data-testid="check-result" title={<Typography.Text>{issues.map((i) => i.message).join('；')}</Typography.Text>} />
              )
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
