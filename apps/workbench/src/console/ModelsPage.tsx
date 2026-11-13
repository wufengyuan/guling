import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Form, Input, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { admin, type ModelEntry, type ModelInput } from '../api/admin.ts';
import { attempt } from './shared.tsx';

/** Spec 007 AC5: the catalogue stores KMS references only; routing and egress take effect in step 3.4. */
export function ModelsPage({ canManage, tenantId }: { canManage: boolean; tenantId: string }) {
  const keyPrefix = `openbao:kv/guling/${tenantId}/models/`;
  const qc = useQueryClient();
  const models = useQuery({ queryKey: ['admin', 'models'], queryFn: admin.models });
  const [editing, setEditing] = useState<ModelEntry | 'new'>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin', 'models'] });
  const save = async (v: { name: string; backend: ModelInput['backend']; backendModel: string; egress: boolean; keyRef?: string }) => {
    const ok = await attempt(() => admin.putModel(v.name, { backend: v.backend, backendModel: v.backendModel, egress: v.egress, keyRef: v.keyRef ? keyPrefix + v.keyRef : null }));
    if (ok) {
      setEditing(undefined);
      refresh();
    }
  };
  const initial = editing === 'new' || editing === undefined ? { backend: 'ollama', egress: false } : { ...editing, keyRef: editing.keyRef?.startsWith(keyPrefix) ? editing.keyRef.slice(keyPrefix.length) : '' };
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
      <p className="gl-meta">路由与出域在模型网关上线后（步骤 3.4）生效；密钥只填 OpenBao 中的路径，不要填写密钥本身。</p>
      <Table<ModelEntry>
        rowKey="name"
        size="small"
        dataSource={models.data ?? []}
        pagination={false}
        columns={[
          { title: '虚拟名', dataIndex: 'name', render: (n: string) => <span className="gl-mono">{n}</span> },
          { title: '后端', dataIndex: 'backend' },
          { title: '后端模型', dataIndex: 'backendModel' },
          { title: '出域', dataIndex: 'egress', render: (e: boolean) => (e ? <Tag color="volcano">出域</Tag> : <Tag>域内</Tag>) },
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
            <Select options={['sim', 'ollama', 'deepseek', 'openai-compatible'].map((b) => ({ value: b, label: b }))} />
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
