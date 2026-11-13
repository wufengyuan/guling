import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Checkbox, Form, Input, Modal, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { admin, initialPassword, type Member } from '../api/admin.ts';
import { ROLE_TEXT, STATUS_TEXT, attempt } from './shared.tsx';

const TENANT_ROLES = ['tenant_admin', 'auditor'];

/** Spec 007 AC2: members, status and tenant roles (server rules decide; errors shown as returned). */
export function MembersPage({ selfId }: { selfId: string }) {
  const qc = useQueryClient();
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members });
  const [creating, setCreating] = useState(false);
  const [shownPassword, setShownPassword] = useState<{ login: string; password: string }>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin', 'members'] });

  const create = async (v: { login: string; displayName: string; tenantRoles?: string[] }) => {
    const password = initialPassword();
    const created = await attempt(() => admin.createMember({ login: v.login, displayName: v.displayName, password, tenantRoles: v.tenantRoles ?? [] }));
    if (created) {
      setCreating(false);
      setShownPassword({ login: created.login, password });
      refresh();
    }
  };

  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          成员
        </Typography.Title>
        <Button type="primary" size="small" onClick={() => setCreating(true)}>
          添加成员
        </Button>
      </Space>
      <Table<Member>
        rowKey="id"
        size="small"
        loading={members.isLoading}
        dataSource={members.data ?? []}
        pagination={{ pageSize: 20 }}
        columns={[
          { title: '登录名', dataIndex: 'login' },
          { title: '姓名', dataIndex: 'displayName' },
          { title: '状态', dataIndex: 'status', render: (s: string) => <Tag color={s === 'active' ? 'green' : 'default'}>{STATUS_TEXT[s]}</Tag> },
          {
            title: '租户角色',
            render: (_: unknown, m) => (
              <Checkbox.Group
                aria-label={`${m.login} 的租户角色`}
                value={m.tenantRoles}
                disabled={m.id === selfId}
                options={TENANT_ROLES.map((r) => ({ label: ROLE_TEXT[r]!, value: r }))}
                onChange={(roles) => void attempt(() => admin.setMemberRoles(m.id, roles as string[])).then(refresh)}
              />
            ),
          },
          {
            title: '操作',
            render: (_: unknown, m) => (
              <Button size="small" type="link" onClick={() => void attempt(() => admin.setMemberStatus(m.id, m.status === 'active' ? 'disabled' : 'active')).then(refresh)}>
                {m.status === 'active' ? '停用' : '启用'}
              </Button>
            ),
          },
        ]}
      />
      <Modal open={creating} title="添加成员" footer={null} onCancel={() => setCreating(false)} destroyOnHidden>
        <Form layout="vertical" onFinish={(v) => void create(v as { login: string; displayName: string; tenantRoles?: string[] })}>
          <Form.Item label="登录名" name="login" rules={[{ required: true, message: '请输入登录名' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="姓名" name="displayName" rules={[{ required: true, message: '请输入姓名' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="租户角色" name="tenantRoles">
            <Checkbox.Group options={TENANT_ROLES.map((r) => ({ label: ROLE_TEXT[r]!, value: r }))} />
          </Form.Item>
          <Button type="primary" htmlType="submit">
            创建
          </Button>
        </Form>
      </Modal>
      {/* Shown once. Unmounted (not just hidden) when closed: antd keeps a closing modal's last content, and the
          password must leave the page and every state at once (spec 007 AC2). */}
      {shownPassword ? (
        <Modal open title="初始密码（只显示一次）" maskClosable={false} keyboard={false} onOk={() => setShownPassword(undefined)} onCancel={() => setShownPassword(undefined)} okText="我已记下" cancelButtonProps={{ style: { display: 'none' } }}>
          <p>
            请将初始密码通过安全渠道交给 <b>{shownPassword.login}</b>，关闭后无法再次查看：
          </p>
          <Typography.Paragraph copyable code data-testid="initial-password">
            {shownPassword.password}
          </Typography.Paragraph>
        </Modal>
      ) : null}
    </div>
  );
}
