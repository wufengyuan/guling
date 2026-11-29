import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Form, Input, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { admin, type ModelEntry, type ModelInput } from '../api/admin.ts';
import { ApiError } from '../api/client.ts';
import { ModelProviders } from '../settings/ModelProviders.tsx';
import { attempt } from './shared.tsx';

/** Spec 007 AC5 / spec 013: the catalogue routes the model gateway; KMS references only; tenant egress switch. */
export function ModelsPage({ canManage, tenantId }: { canManage: boolean; tenantId: string }) {
  const keyPrefix = `openbao:kv/guling/${tenantId}/models/`;
  const qc = useQueryClient();
  const models = useQuery({ queryKey: ['admin', 'models'], queryFn: admin.models });
  const egress = useQuery({ queryKey: ['admin', 'egress'], queryFn: admin.egress });
  // Spec 022 AC1: the backend choices are the deployment's configured backends (names and egress, never URLs).
  const backends = useQuery({ queryKey: ['admin', 'model-backends'], queryFn: admin.modelBackends });
  const configured = new Set((backends.data ?? []).map((b) => b.name));
  const toggleEgress = async (allowed: boolean) => {
    if (await attempt(() => admin.setEgress(allowed))) void qc.invalidateQueries({ queryKey: ['admin', 'egress'] });
  };
  const [editing, setEditing] = useState<ModelEntry | 'new'>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin', 'models'] });
  const done = () => {
    setEditing(undefined);
    refresh();
  };
  const save = async (v: { name: string; backend: ModelInput['backend']; backendModel: string; egress: boolean; keyRef?: string }) => {
    const input: ModelInput = { backend: v.backend, backendModel: v.backendModel, egress: v.egress, keyRef: v.keyRef ? keyPrefix + v.keyRef : null };
    try {
      await admin.putModel(v.name, input);
      done();
    } catch (e) {
      // Spec 013 AC6: the model is routed by spaces and may now leave the domain — list them and ask.
      if (e instanceof ApiError && e.code === 'egress-confirmation-required') {
        Modal.confirm({
          title: '确认改为可能出域？',
          content: (
            <div>
              <p>{e.message}</p>
              <ul data-testid="affected-spaces">
                {e.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            </div>
          ),
          okText: '确认保存',
          cancelText: '取消',
          onOk: async () => {
            if (await attempt(() => admin.putModel(v.name, { ...input, confirmEgress: true }))) done();
          },
        });
        return;
      }
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  const initial = editing === 'new' || editing === undefined ? { backend: backends.data?.find((b) => !b.egress)?.name, egress: false } : { ...editing, keyRef: editing.keyRef?.startsWith(keyPrefix) ? editing.keyRef.slice(keyPrefix.length) : '' };
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          模型目录
        </Typography.Title>
        {canManage ? (
          <Button type="primary" size="small" onClick={() => setEditing('new')}>
            添加模型
          </Button>
        ) : null}
      </Space>
      <Space style={{ marginBottom: 8 }}>
        <Switch
          data-testid="egress-switch"
          checked={egress.data?.allowed === true}
          disabled={!canManage || egress.data === undefined}
          onChange={(v) => void toggleEgress(v)}
        />
        <span>允许本租户出域</span>
        <span className="gl-meta">关闭时，标为出域的模型改用本地模型（全域内模式）；开启后，发往云端的请求仍会逐次检查，含证件号、手机号、病历号等真实标识即拒绝。</span>
      </Space>
      {/* Spec 054: the same providers as the workbench's 设置 › 模型 (one backend). */}
      {canManage ? (
        <div style={{ maxWidth: 820, margin: '8px 0 20px' }}>
          <ModelProviders />
        </div>
      ) : null}
      <p className="gl-meta">密钥只填 OpenBao 中的路径，不要填写密钥本身。由"模型提供商"添加的模型（后端以 tp- 开头）在上方管理。</p>
      <Table<ModelEntry>
        rowKey="name"
        size="small"
        dataSource={models.data ?? []}
        pagination={false}
        columns={[
          { title: '虚拟名', dataIndex: 'name', render: (n: string) => <span className="gl-mono">{n}</span> },
          { title: '后端', dataIndex: 'backend', render: (b: string) => (backends.data !== undefined && !configured.has(b) ? <Space size={4}>{b}<Tag color="red">后端未配置</Tag></Space> : b) },
          { title: '后端模型', dataIndex: 'backendModel' },
          { title: '出域', dataIndex: 'egress', render: (e: boolean) => (e ? <Tag color="volcano">出域</Tag> : <Tag>域内</Tag>) },
          // 2026-11-29: the reply cap in force (set in 设置 › 模型 above, else the default by model name).
          { title: '回复上限', dataIndex: 'maxOutputTokens', render: (n: number, m: ModelEntry) => <span data-testid="catalog-cap">{n}{m.maxOutputTokensSet ? '' : <span className="gl-meta">（缺省）</span>}</span> },
          { title: '密钥引用', dataIndex: 'keyRef', render: (k: string | null) => <span className="gl-mono">{k ?? '—'}</span> },
          ...(canManage
            ? [
                {
                  title: '操作',
                  render: (_: unknown, m: ModelEntry) => (
                    <Space>
                      <Button size="small" type="link" onClick={() => setEditing(m)}>
                        修改
                      </Button>
                      <Popconfirm title={`删除 ${m.name}？`} onConfirm={() => void attempt(() => admin.deleteModel(m.name)).then(refresh)}>
                        <Button size="small" type="link" danger>
                          删除
                        </Button>
                      </Popconfirm>
                    </Space>
                  ),
                },
              ]
            : []),
        ]}
      />
      <Modal open={editing !== undefined} title={editing === 'new' ? '添加模型' : '修改模型'} footer={null} onCancel={() => setEditing(undefined)} destroyOnHidden>
        <Form layout="vertical" initialValues={initial} onFinish={(v) => void save(v as never)}>
          <Form.Item label="虚拟名" name="name" rules={[{ required: true, pattern: /^[a-z0-9][a-z0-9._-]{1,63}$/, message: '小写字母、数字、点、下划线、连字符，2–64 字' }]}>
            <Input disabled={editing !== 'new'} />
          </Form.Item>
          <Form.Item label="后端" name="backend">
            <Select options={(backends.data ?? []).map((b) => ({ value: b.name, label: b.egress ? `${b.name}（出域）` : b.name }))} notFoundContent="部署未配置模型后端" />
          </Form.Item>
          <Form.Item label="后端模型名" name="backendModel" rules={[{ required: true, message: '请输入后端模型名' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="出域" name="egress" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item label="密钥名称（OpenBao 本租户路径下）" name="keyRef" rules={[{ pattern: /^[a-z0-9-]{1,64}$/, message: '小写字母、数字或连字符，1–64 字' }]}>
            <Input addonBefore={<span className="gl-mono">…/models/</span>} placeholder="deepseek" aria-label="密钥名称" />
          </Form.Item>
          <Button type="primary" htmlType="submit">
            保存
          </Button>
        </Form>
      </Modal>
    </div>
  );
}
