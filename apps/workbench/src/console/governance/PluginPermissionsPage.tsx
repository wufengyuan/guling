// Spec 056 package A (module 3): a space's plugin permission matrix, read-only. Rows: market plugins, data plugins and
// connector plugins covering the space; columns: scope, state, space disable, role ceiling, the space's narrowing, the
// effective roles and the confirmed tools. Changes go through the existing write entries (links below), never here.
import { useQuery } from '@tanstack/react-query';
import { Alert, Empty, Select, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { governanceApi, type PluginPermissionRow } from '../../api/governance.ts';
import { displayText } from '../../text/invisible.ts';
import { PURPOSE_TEXT, ROLE_SET_TEXT, ReadError, useManagedSpaces } from './common.tsx';

const KIND_TEXT: Record<string, string> = { market: '市场插件', data: '数据插件', connector: '连接器插件' };
const SCOPE_TEXT: Record<string, string> = { tenant: '租户', space: '空间' };
const STATE_TEXT: Record<string, string> = {
  active: '可用', withdrawn: '已撤回（仍生效）', revoked: '已安全撤回', blocked: '冲突阻断', 'not-opened': '未开放', suspended: '暂停安装',
  none: '无沙箱', installing: '安装中', starting: '启动中', ready: '就绪', exited: '已退出', draining: '排空中', stopped: '已停止', disabled: '已停用', retired: '已下线',
};

export function PluginPermissionsPage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const { spaces, error } = useManagedSpaces(isAdmin, ownedSpaces);
  const [picked, setPicked] = useState<string>();
  const spaceId = picked ?? spaces[0]?.id;
  const q = useQuery({ queryKey: ['governance', 'plugin-permissions', spaceId], queryFn: () => governanceApi.pluginPermissions(spaceId!), enabled: spaceId !== undefined, retry: false });
  if (error !== null && error !== undefined) return <Alert type="error" showIcon title="空间列表读取失败" />;
  if (spaces.length === 0) return <Empty description="没有可查看的空间" />;
  // Write entries (existing pages): disables and installs, data plugin narrowing / ceilings, connectors, space config.
  const editLink = (r: PluginPermissionRow) => {
    if (r.kind === 'connector') return <a href="#/console/plugins">连接器插件</a>;
    if (r.kind === 'data') return isAdmin ? <a href={`#/console/data-plugins/${encodeURIComponent(r.id)}`}>角色上限</a> : <a href="#/console/space-data-plugins">收窄角色</a>;
    return <a href="#/console/installs">禁用 / 更新</a>;
  };
  const m = q.data;
  return (
    <div data-testid="plugin-permissions-page">
      <Typography.Title level={4} className="gl-serif" style={{ marginTop: 0 }}>插件权限</Typography.Title>
      <Space style={{ marginBottom: 12 }} wrap>
        <span>空间</span>
        <Select style={{ width: 240 }} value={spaceId} onChange={setPicked} options={spaces.map((s) => ({ value: s.id, label: displayText(s.name) }))} aria-label="空间" />
        {m ? (
          <>
            <Tag color={m.localTools ? 'green' : 'default'} data-testid="local-tools">本地工具：{m.localTools ? '开启' : '关闭'}</Tag>
            <Tag color={m.allowMemberPluginInstalls ? 'green' : 'default'}>成员自装插件：{m.allowMemberPluginInstalls ? '允许' : '不允许'}</Tag>
            <a href="#/console/spaces">修改空间配置</a>
          </>
        ) : null}
      </Space>
      {q.isError ? <ReadError query={q} /> : null}
      {m ? (
        <>
          {(['market', 'data', 'connector'] as const).filter((k) => m.sources[k] === 'unavailable').map((k) => (
            <Alert key={k} type="info" showIcon style={{ marginBottom: 8 }} title={`${KIND_TEXT[k]}：本部署未启用`} />
          ))}
          <Table
            size="small"
            rowKey={(r) => `${r.kind}:${r.id}`}
            pagination={false}
            dataSource={m.rows}
            data-testid="plugin-matrix"
            locale={{ emptyText: '本空间没有生效的插件' }}
            columns={[
              { title: '插件', key: 'name', render: (_: unknown, r: PluginPermissionRow) => <><div>{displayText(r.title ?? r.name)}</div><Typography.Text type="secondary" style={{ fontSize: 12 }}>{displayText(r.name)}{r.version ? ` · ${r.version}` : ''}</Typography.Text></> },
              { title: '类别', dataIndex: 'kind', render: (k: string) => KIND_TEXT[k] ?? k },
              { title: '安装范围', dataIndex: 'scope', render: (s: string) => SCOPE_TEXT[s] ?? s },
              { title: '状态', dataIndex: 'state', render: (s: string) => STATE_TEXT[s] ?? s },
              { title: '空间禁用', dataIndex: 'disabled', render: (d: boolean) => (d ? <Tag color="red">已禁用</Tag> : '—') },
              { title: '角色上限', dataIndex: 'ceilingRoles', render: (r: string[] | null, row: PluginPermissionRow) => (row.kind === 'data' ? ROLE_SET_TEXT(r) : '—') },
              { title: '本空间收窄', dataIndex: 'roles', render: (r: string[] | null, row: PluginPermissionRow) => (row.kind === 'data' ? ROLE_SET_TEXT(r) : '—') },
              { title: '生效角色', dataIndex: 'effectiveRoles', render: (r: string[] | null, row: PluginPermissionRow) => (row.kind === 'data' ? ROLE_SET_TEXT(r) : '空间成员') },
              {
                title: '已确认工具', dataIndex: 'tools',
                render: (tools: PluginPermissionRow['tools']) => (tools.length === 0 ? '—' : (
                  <Space orientation="vertical" size={0}>
                    {tools.map((t) => <span key={`${t.server}/${t.tool}`}>{displayText(`${t.server}.${t.tool}`)} <Tag>{t.level}</Tag>{t.purposes.map((p) => PURPOSE_TEXT[p] ?? p).join('、')}</span>)}
                  </Space>
                )),
              },
              { title: '生效', dataIndex: 'effective', render: (e: boolean) => (e ? <Tag color="green">生效</Tag> : <Tag>不生效</Tag>) },
              { title: '修改', key: 'edit', render: (_: unknown, r: PluginPermissionRow) => editLink(r) },
            ]}
          />
          <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
            只读总览。市场插件与连接器插件对能进入本空间的成员生效；数据插件另按角色上限与本空间收窄判定，每次调用由数据网关按调用者本人再判定。
          </Typography.Paragraph>
        </>
      ) : null}
    </div>
  );
}
