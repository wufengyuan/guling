// Spec 056 package A (module 3): a space's plugin permission matrix. Rows: market plugins, data plugins and connector
// plugins covering the space; columns: scope, state, space disable, role ceiling, the space's narrowing, the effective
// roles and the confirmed tools. P1: tenant admins set a data tool's role whitelist here (per install, every space; the
// server intersects it with each space's roles). Other changes go through the existing write entries (links below).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Empty, Modal, Radio, Select, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { governanceApi, type PluginPermissionRow, type PluginTool } from '../../api/governance.ts';
import { displayText } from '../../text/invisible.ts';
import { attempt, ROLE_TEXT } from '../shared.tsx';
import { PURPOSE_TEXT, ROLE_SET_TEXT, ReadError, useManagedSpaces } from './common.tsx';

const roleLabel = (r: string) => ROLE_TEXT[r] ?? r;
const roleSetLabel = (r: string[] | null | undefined) => (r === null || r === undefined || r.length === 0 ? ROLE_SET_TEXT(r) : r.map(roleLabel).join('、'));

interface ToolTarget {
  installId: string;
  pluginName: string;
  tool: PluginTool;
}

/** Spec 056 P1: one data tool's role whitelist (tenant admins). "不另限" removes the rule. */
function ToolRolesDialog({ target, roleNames, onClose, onSaved }: { target: ToolTarget; roleNames: string[]; onClose: () => void; onSaved: () => void }) {
  const initial = target.tool.toolRoles ?? null;
  const [limited, setLimited] = useState(initial !== null);
  const [picked, setPicked] = useState<string[]>(initial ?? []);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    const r = await attempt(() => governanceApi.putDataToolRoles(target.installId, target.tool.server, target.tool.tool, limited ? picked : null));
    setSaving(false);
    if (r !== undefined) onSaved();
  };
  return (
    <Modal open title={`工具角色：${displayText(`${target.tool.server}.${target.tool.tool}`)}`} okText="保存" cancelText="取消" onOk={() => void save()} confirmLoading={saving} onCancel={onClose} destroyOnHidden>
      <Typography.Paragraph type="secondary">
        对 {displayText(target.pluginName)} 覆盖的所有空间生效，并与各空间的角色上限和收窄取交集：只能收窄，不能放宽。
      </Typography.Paragraph>
      <Radio.Group value={limited ? 'limited' : 'none'} onChange={(e) => setLimited(e.target.value === 'limited')} style={{ marginBottom: 12 }}>
        <Space orientation="vertical">
          <Radio value="none" data-testid="tool-roles-none">不另限（按空间的生效角色）</Radio>
          <Radio value="limited" data-testid="tool-roles-limited">只允许所选角色（不选即全部拒绝）</Radio>
        </Space>
      </Radio.Group>
      <div>
        <Checkbox.Group disabled={!limited} value={picked} onChange={(v) => setPicked(v as string[])} options={roleNames.map((r) => ({ value: r, label: roleLabel(r) }))} data-testid="tool-roles-options" />
      </div>
    </Modal>
  );
}

const KIND_TEXT: Record<string, string> = { market: '市场插件', data: '数据插件', connector: '连接器插件' };
const SCOPE_TEXT: Record<string, string> = { tenant: '租户', space: '空间' };
const STATE_TEXT: Record<string, string> = {
  active: '可用', withdrawn: '已撤回（仍生效）', revoked: '已安全撤回', blocked: '冲突阻断', 'not-opened': '未开放', suspended: '暂停安装',
  none: '无沙箱', installing: '安装中', starting: '启动中', ready: '就绪', exited: '已退出', draining: '排空中', stopped: '已停止', disabled: '已停用', retired: '已下线',
};

export function PluginPermissionsPage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const { spaces, error } = useManagedSpaces(isAdmin, ownedSpaces);
  const [picked, setPicked] = useState<string>();
  const [editing, setEditing] = useState<ToolTarget>();
  const qc = useQueryClient();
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
                title: '已确认工具（工具角色）', dataIndex: 'tools',
                render: (tools: PluginPermissionRow['tools'], row: PluginPermissionRow) => (tools.length === 0 ? '—' : (
                  <Space orientation="vertical" size={2}>
                    {tools.map((t) => (
                      <span key={`${t.server}/${t.tool}`} data-testid="plugin-tool">
                        {displayText(`${t.server}.${t.tool}`)} <Tag>{t.level}</Tag>{t.purposes.map((p) => PURPOSE_TEXT[p] ?? p).join('、')}
                        {' · '}
                        <Typography.Text type={t.toolRoles === null || t.toolRoles === undefined ? 'secondary' : undefined} data-testid="tool-effective-roles">
                          {t.toolRoles === null || t.toolRoles === undefined ? '工具不另限' : `工具限：${roleSetLabel(t.toolRoles)}`}；生效：{roleSetLabel(t.effectiveRoles)}
                        </Typography.Text>
                        {isAdmin && row.kind === 'data' ? (
                          <Button size="small" type="link" data-testid="edit-tool-roles" onClick={() => setEditing({ installId: row.id, pluginName: row.title ?? row.name, tool: t })}>设置角色</Button>
                        ) : null}
                      </span>
                    ))}
                  </Space>
                )),
              },
              { title: '生效', dataIndex: 'effective', render: (e: boolean) => (e ? <Tag color="green">生效</Tag> : <Tag>不生效</Tag>) },
              { title: '修改', key: 'edit', render: (_: unknown, r: PluginPermissionRow) => editLink(r) },
            ]}
          />
          <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
            市场插件与连接器插件对能进入本空间的成员生效；数据插件另按角色上限、本空间收窄与逐工具角色判定（取交集），每次调用由数据网关按调用者本人再判定。
            {isAdmin ? '租户管理员可在"已确认工具"中逐个工具设置角色。' : ''}
          </Typography.Paragraph>
          {editing !== undefined ? (
            <ToolRolesDialog
              target={editing}
              roleNames={m.roleNames}
              onClose={() => setEditing(undefined)}
              onSaved={() => {
                setEditing(undefined);
                void qc.invalidateQueries({ queryKey: ['governance', 'plugin-permissions'] });
              }}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
