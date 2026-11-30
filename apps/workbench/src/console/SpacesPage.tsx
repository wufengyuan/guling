import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Drawer, Form, Input, InputNumber, Radio, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { ApiError } from '../api/client.ts';
import { admin, type Space as SpaceDto, type SpaceConfig } from '../api/admin.ts';
import { ROLE_TEXT, STATUS_TEXT, attempt, kernelChoice } from './shared.tsx';
import { zh } from '../i18n/zh.ts';
import { organization, SPACE_KIND_TEXT, unitPath, type SpaceKind } from '../api/organization.ts';
import { SpacePlacementForm, type PlacedSpace } from './SpacePlacement.tsx';

/** Spec 007 AC4: versioned configuration; a stale revision is a 409 that asks for a refresh. */
export function SpaceConfigForm({ spaceId, canWrite, team = false }: { spaceId: string; canWrite: boolean; /** Spec 057: a team space's data boundary is fixed. */ team?: boolean }) {
  const qc = useQueryClient();
  const current = useQuery({ queryKey: ['admin', 'config', spaceId], queryFn: () => admin.spaceConfig(spaceId) });
  const models = useQuery({ queryKey: ['admin', 'models'], queryFn: admin.models, enabled: canWrite });
  const [conflict, setConflict] = useState(false);
  // Spec 017 AC11: enabling break-glass needs an active auditor (409 `no-auditor`), shown with the server's message.
  const [refused, setRefused] = useState<string>();
  if (current.isError) return <Alert type="error" showIcon title={current.error instanceof ApiError ? current.error.message : String(current.error)} data-testid="config-error" />;
  if (!current.data) return null;
  const { revision, kernelVersion, config } = current.data;
  const executableMembers = (current.data as { executablePluginMembers?: number }).executablePluginMembers;
  // Spec 024 AC14: read-only executor status (absent when the server could not compute it).
  const executor = (current.data as { executorStatus?: { state: string; ceiling?: string; parentRouteInDomain?: boolean } }).executorStatus;
  const modelOptions = [{ value: '', label: '（未设置）' }, ...(models.data ?? []).map((m) => ({ value: m.name, label: `${m.name}（${m.backend}${m.egress ? '，出域' : ''}）` }))];
  const save = async (v: { orchestrator?: string; executor?: string; toolAllowlist: string; defaultScope: 'own' | 'space'; defaultPurpose: SpaceConfig['defaultPurpose']; breakGlassMaxMinutes?: number | null; grantRequestsAllowed?: boolean; localTools?: boolean; allowMemberPluginInstalls?: boolean }) => {
    const toolAllowlist: Record<string, string[]> = {};
    const bad: string[] = [];
    for (const line of (v.toolAllowlist ?? '').split('\n')) {
      if (line.trim() === '') continue;
      // Split at the first colon only: tool names may themselves contain ':'.
      const at = line.indexOf(':');
      const role = at > 0 ? line.slice(0, at).trim() : '';
      if (role === '') {
        bad.push(line.trim());
        continue;
      }
      toolAllowlist[role] = line.slice(at + 1).split(',').map((t) => t.trim()).filter(Boolean);
    }
    if (bad.length > 0) {
      await attempt(() => Promise.reject(new Error(`无法识别的工具白名单行（应为“角色: 工具1, 工具2”）：${bad.join('；')}`)));
      return;
    }
    // Spec 045 AC2: keys the form does not edit (e.g. the authoring allowlist) are kept as they are.
    const { presets: _deprecated, ...kept } = config;
    const next: SpaceConfig = {
      ...kept,
      modelRoute: { ...(v.orchestrator ? { orchestrator: v.orchestrator } : {}), ...(v.executor ? { executor: v.executor } : {}) },
      toolAllowlist,
      defaultScope: v.defaultScope,
      defaultPurpose: v.defaultPurpose,
      breakGlassMaxMinutes: v.breakGlassMaxMinutes ?? 0,
      grantRequestsAllowed: v.grantRequestsAllowed === true,
      localTools: v.localTools !== false,
      allowMemberPluginInstalls: v.allowMemberPluginInstalls !== false,
    };
    setConflict(false);
    setRefused(undefined);
    try {
      await admin.putSpaceConfig(spaceId, revision, next);
      void qc.invalidateQueries({ queryKey: ['admin', 'config', spaceId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'spaces'] });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === 'no-auditor') setRefused(e.message);
      else if (e instanceof ApiError && e.status === 409) setConflict(true);
      else await attempt(() => Promise.reject(e));
    }
  };
  return (
    <div data-testid="space-config">
      <p className="gl-meta">
        配置版本 {revision}；内核版本 {kernelVersion ?? '（生产版本）'}（只读，在空间列表中切换）
      </p>
      {conflict ? (
        <Alert
          type="warning"
          showIcon
          title="配置已被他人修改，请刷新后重试"
          action={
            <Button size="small" onClick={() => void current.refetch().then(() => setConflict(false))}>
              刷新
            </Button>
          }
          style={{ marginBottom: 12 }}
        />
      ) : null}
      {refused ? <Alert type="error" showIcon closable title={refused} onClose={() => setRefused(undefined)} style={{ marginBottom: 12 }} data-testid="config-refused" /> : null}
      <Form
        key={revision}
        layout="vertical"
        disabled={!canWrite}
        initialValues={{
          orchestrator: config.modelRoute.orchestrator ?? '',
          executor: config.modelRoute.executor ?? '',
          toolAllowlist: Object.entries(config.toolAllowlist)
            .map(([r, t]) => `${r}: ${t.join(', ')}`)
            .join('\n'),
          defaultScope: config.defaultScope,
          defaultPurpose: config.defaultPurpose,
          breakGlassMaxMinutes: config.breakGlassMaxMinutes ?? 0,
          grantRequestsAllowed: config.grantRequestsAllowed ?? false,
          localTools: config.localTools ?? true,
          allowMemberPluginInstalls: config.allowMemberPluginInstalls ?? true,
        }}
        onFinish={(v) => void save(v as never)}
      >
        <Space>
          <Form.Item label="编排模型" name="orchestrator">
            <Select style={{ minWidth: 200 }} options={modelOptions} />
          </Form.Item>
          <Form.Item label="执行模型" name="executor">
            <Select style={{ minWidth: 200 }} options={modelOptions} />
          </Form.Item>
        </Space>
        <Form.Item label="按角色的工具白名单（每行：角色: 工具1, 工具2；步骤 3.1 生效）" name="toolAllowlist" extra={team ? '团队空间不开放连接器工具' : undefined}>
          <Input.TextArea autoSize={{ minRows: 2, maxRows: 8 }} disabled={team} />
        </Form.Item>
        <Form.Item label="默认数据范围" name="defaultScope" extra={team ? '团队空间固定为「本人负责」' : undefined}>
          <Radio.Group disabled={team} options={[{ label: '本人负责', value: 'own' }, { label: '本空间', value: 'space' }]} />
        </Form.Item>
        <Form.Item label="默认用途" name="defaultPurpose">
          <Radio.Group options={[{ label: '临床诊疗', value: 'clinical' }, { label: '质控审计', value: 'qc_audit' }, { label: '科研', value: 'research' }]} />
        </Form.Item>
        <Form.Item label="允许其他空间成员申请临时授权" name="grantRequestsAllowed" valuePropName="checked" extra="关闭时本空间不出现在可申请列表中，申请一律不受理">
          <Switch aria-label="允许其他空间成员申请临时授权" disabled={team} />
        </Form.Item>
        {/* Spec 040 AC2: the scope of the switch is stated next to it. */}
        <Form.Item name="localTools" valuePropName="checked" extra={zh.localTools.scope}>
          <Checkbox aria-label={zh.localTools.label}>{zh.localTools.label}</Checkbox>
        </Form.Item>
        <Form.Item noStyle shouldUpdate={(a, b) => a.localTools !== b.localTools}>
          {({ getFieldValue }) => (getFieldValue('localTools') === false && config.localTools !== false ? <Alert type="warning" showIcon title="关闭后成员个人实例中的命令与文件工具不可用；含代码的插件仍会运行（R120）" style={{ marginBottom: 12 }} data-testid="local-tools-impact" /> : null)}
        </Form.Item>
        {/* Spec 045 AC2: members' personal installs in this space (spec 041 AC14, default on). */}
        <Form.Item name="allowMemberPluginInstalls" valuePropName="checked">
          <Checkbox aria-label="允许成员个人安装">允许成员个人安装</Checkbox>
        </Form.Item>
        <Form.Item noStyle shouldUpdate={(a, b) => a.allowMemberPluginInstalls !== b.allowMemberPluginInstalls}>
          {({ getFieldValue }) => (getFieldValue('allowMemberPluginInstalls') === false && config.allowMemberPluginInstalls !== false ? <Alert type="warning" showIcon title="关闭后本空间成员的个人安装不生效、也不能新装" style={{ marginBottom: 12 }} data-testid="member-installs-impact" /> : null)}
        </Form.Item>
        {executor !== undefined ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            data-testid="executor-status"
            title={zh.executorStatus.state(executor.state, executor.ceiling)}
            {...(executor.parentRouteInDomain === false && (executor.state === 'per-session-ready' || executor.state === 'shared-ready') ? { description: zh.executorStatus.structuredOnly } : {})}
          />
        ) : null}
        {config.localTools === false && (executableMembers ?? 0) > 0 ? <Alert type="info" showIcon title={zh.localTools.executableMembers(executableMembers!)} style={{ marginBottom: 12 }} data-testid="executable-members" /> : null}
        <Form.Item label="紧急访问时长上限（分钟，0–240；0 表示不允许）" name="breakGlassMaxMinutes" extra="大于 0 时租户内须有状态正常的审计员；调低即时生效">
          <InputNumber min={0} max={240} precision={0} disabled={team} />
        </Form.Item>
        {canWrite ? (
          <Button type="primary" htmlType="submit">
            保存配置
          </Button>
        ) : null}
      </Form>
    </div>
  );
}

function SpaceMembers({ spaceId, isAdmin }: { spaceId: string; isAdmin: boolean }) {
  const qc = useQueryClient();
  const members = useQuery({ queryKey: ['admin', 'space-members', spaceId], queryFn: () => admin.spaceMembers(spaceId) });
  // Adding people needs the tenant's member list: tenant admins only in v0 (spec 007 AC3).
  const everyone = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, enabled: isAdmin });
  const [adding, setAdding] = useState<string>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin', 'space-members', spaceId] });
  const candidates = (everyone.data ?? []).filter((m) => m.status === 'active' && !(members.data ?? []).some((x) => x.memberId === m.id));
  return (
    <>
    {isAdmin ? (
      <Space.Compact style={{ marginBottom: 8 }}>
        <Select
          aria-label="选择要加入的成员"
          style={{ minWidth: 240 }}
          value={adding}
          onChange={setAdding}
          placeholder="选择成员加入本空间"
          options={candidates.map((m) => ({ value: m.id, label: `${m.displayName}（${m.login}）` }))}
        />
        <Button type="primary" disabled={adding === undefined} onClick={() => void attempt(() => admin.putSpaceMember(spaceId, adding!, ['member'])).then(() => (setAdding(undefined), refresh()))}>
          加入
        </Button>
      </Space.Compact>
    ) : null}
    <Table
      rowKey="memberId"
      size="small"
      pagination={false}
      dataSource={members.data ?? []}
      columns={[
        { title: '登录名', dataIndex: 'login' },
        { title: '姓名', dataIndex: 'displayName' },
        {
          title: '空间角色',
          render: (_: unknown, m: { memberId: string; roles: string[] }) => (
            <Select
              mode="tags"
              aria-label="空间角色"
              style={{ minWidth: 220 }}
              value={m.roles}
              options={['space_owner', 'member'].map((r) => ({ value: r, label: ROLE_TEXT[r] }))}
              onChange={(roles: string[]) => void attempt(() => admin.putSpaceMember(spaceId, m.memberId, roles)).then(refresh)}
            />
          ),
        },
      ]}
    />
    </>
  );
}

/** Spec 007 AC3/AC4/AC6: tenant admins see every space; space owners only theirs (from "my spaces"). */
export function SpacesPage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const qc = useQueryClient();
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin });
  const kernels = useQuery({ queryKey: ['admin', 'kernels'], queryFn: admin.kernels, enabled: isAdmin });
  const [open, setOpen] = useState<{ id: string; name: string; tab: 'config' | 'members' | 'placement'; kind?: SpaceKind }>();
  const [creating, setCreating] = useState(false);
  const units = useQuery({ queryKey: ['admin', 'org-units'], queryFn: organization.units, enabled: isAdmin });
  // Owners only see id and name (from "my spaces"); admin-only columns are not rendered for them.
  const rows = (isAdmin ? (all.data ?? []) : ownedSpaces) as SpaceDto[];
  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin', 'spaces'] });
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          {isAdmin ? '空间' : '我负责的空间'}
        </Typography.Title>
        {isAdmin ? (
          <Button size="small" type="primary" onClick={() => setCreating(true)} data-testid="space-create">
            创建空间
          </Button>
        ) : null}
      </Space>
      <Table
        rowKey="id"
        size="small"
        dataSource={rows}
        pagination={{ pageSize: 20 }}
        columns={[
          { title: '名称', dataIndex: 'name' },
          // Spec 057: kind, parent and org binding.
          { title: '类型', render: (_: unknown, s: SpaceDto) => <Tag data-testid={`space-kind-${s.name}`}>{SPACE_KIND_TEXT[s.kind ?? 'general']}</Tag> },
          ...(isAdmin
            ? [
                { title: '上级', render: (_: unknown, s: SpaceDto) => rows.find((x) => x.id === s.parentId)?.name ?? '' },
                { title: '组织单元', render: (_: unknown, s: SpaceDto) => unitPath(units.data ?? [], s.orgUnitId) },
                { title: '状态', dataIndex: 'status', render: (s: string) => <Tag color={s === 'active' ? 'green' : 'default'}>{STATUS_TEXT[s]}</Tag> },
                { title: '配置版本', dataIndex: 'configRevision' },
                {
                  title: '内核版本',
                  render: (_: unknown, s: SpaceDto) => {
                    const k = kernelChoice(s.kernelVersion, kernels.data?.versions ?? [], kernels.data?.production);
                    return (
                      <Select
                        size="small"
                        aria-label={`${s.name} 的内核版本`}
                        style={{ minWidth: 190 }}
                        value={k.value}
                        options={k.options}
                        onChange={(v: string) => void attempt(() => admin.setSpaceKernel(s.id, k.toApi(v))).then(refresh)}
                      />
                    );
                  },
                },
              ]
            : []),
          {
            title: '操作',
            render: (_: unknown, s: { id: string; name: string; status?: string; kind?: SpaceKind }) => (
              <Space>
                <Button size="small" type="link" onClick={() => setOpen({ id: s.id, name: s.name, tab: 'config', ...(s.kind ? { kind: s.kind } : {}) })}>
                  配置
                </Button>
                {isAdmin ? (
                  <Button size="small" type="link" onClick={() => setOpen({ id: s.id, name: s.name, tab: 'placement' })}>
                    类型与层级
                  </Button>
                ) : null}
                <Button size="small" type="link" onClick={() => setOpen({ id: s.id, name: s.name, tab: 'members' })}>
                  成员
                </Button>
                {isAdmin && s.status ? (
                  <Button size="small" type="link" onClick={() => void attempt(() => admin.setSpaceStatus(s.id, s.status === 'active' ? 'disabled' : 'active')).then(refresh)}>
                    {s.status === 'active' ? '停用' : '启用'}
                  </Button>
                ) : null}
              </Space>
            ),
          },
        ]}
      />
      <Drawer open={open !== undefined} width={560} title={open ? `${open.name} · ${open.tab === 'config' ? '配置' : open.tab === 'members' ? '成员' : '类型与层级'}` : ''} onClose={() => setOpen(undefined)} destroyOnHidden>
        {open?.tab === 'config' ? <SpaceConfigForm spaceId={open.id} canWrite team={open.kind === 'team'} /> : null}
        {open?.tab === 'placement' ? <SpacePlacementForm space={rows.find((x) => x.id === open.id) as PlacedSpace | undefined} spaces={rows as PlacedSpace[]} onDone={() => (setOpen(undefined), refresh())} /> : null}
        {open?.tab === 'members' ? <SpaceMembers spaceId={open.id} isAdmin={isAdmin} /> : null}
      </Drawer>
      <Drawer open={creating} width={480} title="创建空间" onClose={() => setCreating(false)} destroyOnHidden>
        <SpacePlacementForm spaces={rows as PlacedSpace[]} onDone={() => (setCreating(false), refresh())} />
      </Drawer>
    </div>
  );
}
