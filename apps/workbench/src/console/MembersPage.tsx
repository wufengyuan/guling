import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Checkbox, Form, Input, Modal, Space, Switch, Table, Tag, Tooltip, Typography, message } from 'antd';
import { useState } from 'react';
import { admin, initialPassword, type Member } from '../api/admin.ts';
import { ROLE_TEXT, STATUS_TEXT, attempt } from './shared.tsx';
import { MemberSpacesDrawer } from './members/MemberSpaces.tsx';

const TENANT_ROLES = ['tenant_admin', 'auditor'];

type NewMember = { login: string; displayName: string; tenantRoles?: string[]; ssoOnly?: boolean };

/** Platform and tenant administrators never sign in through the IdP (spec 016 AC6); the server enforces it (409). */
const privileged = (m: Member) => m.platformAdmin || m.tenantRoles.includes('tenant_admin');

/** Spec 007 AC2: members, status and tenant roles; spec 016 AC6/AC10: sign-in through the IdP (server rules decide; errors shown as returned). */
export function MembersPage({ selfId }: { selfId: string }) {
  const qc = useQueryClient();
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members });
  const [creating, setCreating] = useState(false);
  const [shownPassword, setShownPassword] = useState<{ login: string; password: string }>();
  const [spacesOf, setSpacesOf] = useState<Member>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin', 'members'] });

  const create = async (v: NewMember) => {
    // IdP-only members get no password at all (spec 016 AC10); the switch in the list then opens IdP sign-in.
    const password = v.ssoOnly ? undefined : initialPassword();
    const input = { login: v.login, displayName: v.displayName, tenantRoles: v.tenantRoles ?? [] };
    const created = await attempt(() => admin.createMember(password === undefined ? input : { ...input, password }));
    if (created) {
      setCreating(false);
      if (password === undefined) void message.success(`已创建 ${created.login}（未设口令），请在列表中开启其单位账号登录`);
      else setShownPassword({ login: created.login, password });
      refresh();
    }
  };

  const setSso = (m: Member, enabled: boolean) => {
    if (enabled) {
      void attempt(() => admin.setMemberSso(m.id, true)).then(refresh);
      return;
    }
    // Turning it off unbinds the IdP identity and ends every session of the member (spec 016 AC6): ask first.
    Modal.confirm({
      title: '关闭单位账号登录？',
      content: `关闭后 ${m.login} 不能再以单位账号登录，并解除其单位账号绑定；该成员当前的全部会话将被结束。`,
      okText: '确认关闭',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await attempt(() => admin.setMemberSso(m.id, false));
        refresh();
      },
    });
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
            title: '单位账号登录',
            render: (_: unknown, m) => {
              const sw = <Switch size="small" aria-label={`${m.login} 的单位账号登录`} checked={m.ssoEnabled} disabled={privileged(m)} onChange={(on) => setSso(m, on)} />;
              // A disabled control swallows pointer events; the wrapper keeps the tooltip reachable.
              return privileged(m) ? (
                <Tooltip title="管理员账号不使用单位账号登录">
                  <span>{sw}</span>
                </Tooltip>
              ) : (
                sw
              );
            },
          },
          {
            title: '操作',
            render: (_: unknown, m) => (
              <>
                <Button size="small" type="link" onClick={() => void attempt(() => admin.setMemberStatus(m.id, m.status === 'active' ? 'disabled' : 'active')).then(refresh)}>
                  {m.status === 'active' ? '停用' : '启用'}
                </Button>
                <Button size="small" type="link" onClick={() => setSpacesOf(m)} data-testid={`member-spaces-${m.login}`}>
                  空间与角色
                </Button>
              </>
            ),
          },
        ]}
      />
      <MemberSpacesDrawer member={spacesOf} onClose={() => setSpacesOf(undefined)} />
      <Modal open={creating} title="添加成员" footer={null} onCancel={() => setCreating(false)} destroyOnHidden>
        <Form layout="vertical" onFinish={(v) => void create(v as NewMember)}>
          <Form.Item label="登录名" name="login" rules={[{ required: true, message: '请输入登录名' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="姓名" name="displayName" rules={[{ required: true, message: '请输入姓名' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="租户角色" name="tenantRoles">
            <Checkbox.Group options={TENANT_ROLES.map((r) => ({ label: ROLE_TEXT[r]!, value: r }))} />
          </Form.Item>
          <Form.Item name="ssoOnly" valuePropName="checked" extra="不生成初始密码；创建后在列表中开启其单位账号登录。">
            <Checkbox>仅单位账号登录（不设口令）</Checkbox>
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
