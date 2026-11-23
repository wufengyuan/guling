// Prototype P0-2 (c): write-only data source credentials. The tenant administrator writes a value under a reference
// (OpenBao `guling/data-sources/<本单位>/<引用>`); the console never shows a value — only the reference names. Writing an
// existing reference rotates it (bound sandboxes take it on their next restart).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Modal, Space, Table, Typography, message } from 'antd';
import { useState } from 'react';
import { CREDENTIAL_REF, credentialsApi } from './credentials-api.ts';
import { dataErrorText } from './errors.ts';

export const CREDENTIAL_REFS_KEY = ['console', 'data-credentials'] as const;

export function CredentialDialog({ open, initialRef, onClose }: { open: boolean; initialRef?: string; onClose: (written?: string) => void }) {
  const [form] = Form.useForm<{ ref: string; value: string }>();
  const [error, setError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const submit = async (v: { ref: string; value: string }) => {
    setSaving(true);
    setError(undefined);
    try {
      await credentialsApi.put(v.ref.trim(), v.value);
      form.resetFields();
      void message.success(`凭据已写入引用 ${v.ref.trim()}（值不会再显示）。已绑定该引用的数据插件请在详情页点"重新启动"后生效。`);
      onClose(v.ref.trim());
    } catch (e) {
      setError(dataErrorText(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal open={open} title="写入数据源凭据" footer={null} onCancel={() => { form.resetFields(); setError(undefined); onClose(); }} destroyOnHidden>
      <Typography.Paragraph type="secondary">凭据只写入密钥库，写入后任何人（包括你）都不能在控制台查看。再次写入同一引用即轮换。请使用最小权限的只读账号口令或令牌。</Typography.Paragraph>
      {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} data-testid="credential-error" /> : null}
      <Form form={form} layout="vertical" initialValues={{ ref: initialRef ?? '' }} onFinish={(v) => void submit(v)} autoComplete="off">
        <Form.Item name="ref" label="凭据引用" extra="3–63 位小写字母、数字或连字符，例如 his-db-ro" rules={[{ required: true, message: '请填写凭据引用' }, { pattern: CREDENTIAL_REF, message: '只能是 3–63 位小写字母、数字或连字符，以字母或数字开头' }]}>
          <Input aria-label="凭据引用" autoComplete="off" data-testid="credential-ref" />
        </Form.Item>
        <Form.Item name="value" label="凭据值" rules={[{ required: true, message: '请填写凭据值' }, { min: 8, max: 4096, message: '长度须为 8–4096 个字符' }, { pattern: /^\S+$/, message: '不能含空格、换行等空白字符' }]}>
          <Input.Password aria-label="凭据值" autoComplete="new-password" visibilityToggle={false} data-testid="credential-value" />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={saving} data-testid="credential-submit">写入</Button>
      </Form>
    </Modal>
  );
}

/** The reference list (names only) with the write / rotate entry. */
export function DataCredentials() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: CREDENTIAL_REFS_KEY, queryFn: credentialsApi.refs, retry: false });
  const [writing, setWriting] = useState<{ ref?: string } | undefined>();
  const close = (written?: string) => {
    setWriting(undefined);
    if (written !== undefined) void qc.invalidateQueries({ queryKey: CREDENTIAL_REFS_KEY });
  };
  return (
    <div style={{ marginTop: 24 }} data-testid="data-credentials">
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={5} style={{ margin: 0 }}>数据源凭据</Typography.Title>
        <Button onClick={() => setWriting({})} data-testid="credential-new">写入凭据</Button>
      </Space>
      {q.isError ? <Alert type="error" showIcon title={dataErrorText(q.error)} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} /> : (
        <Table<{ ref: string }> rowKey="ref" size="small" loading={q.isLoading} pagination={false} dataSource={(q.data ?? []).map((ref) => ({ ref }))} locale={{ emptyText: '还没有写入任何凭据' }}
          columns={[
            { title: '凭据引用', render: (_: unknown, r: { ref: string }) => <span className="gl-mono">{r.ref}</span> },
            { title: '值', render: () => <Typography.Text type="secondary">已写入（不可查看）</Typography.Text> },
            { title: '操作', render: (_: unknown, r: { ref: string }) => <Button size="small" onClick={() => setWriting({ ref: r.ref })}>轮换</Button> },
          ]} />
      )}
      <CredentialDialog open={writing !== undefined} {...(writing?.ref === undefined ? {} : { initialRef: writing.ref })} onClose={close} />
    </div>
  );
}
