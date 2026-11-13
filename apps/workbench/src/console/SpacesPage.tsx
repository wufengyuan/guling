import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Drawer, Form, Input, Radio, Select, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { ApiError } from '../api/client.ts';
import { admin, type Space as SpaceDto, type SpaceConfig } from '../api/admin.ts';
import { ROLE_TEXT, STATUS_TEXT, attempt } from './shared.tsx';

/** Spec 007 AC4: versioned configuration; a stale revision is a 409 that asks for a refresh. */
export function SpaceConfigForm({ spaceId, canWrite }: { spaceId: string; canWrite: boolean }) {
  const qc = useQueryClient();
  const current = useQuery({ queryKey: ['admin', 'config', spaceId], queryFn: () => admin.spaceConfig(spaceId) });
  const models = useQuery({ queryKey: ['admin', 'models'], queryFn: admin.models, enabled: canWrite });
  const [conflict, setConflict] = useState(false);
  if (current.isError) return <Alert type="error" showIcon title={current.error instanceof ApiError ? current.error.message : String(current.error)} data-testid="config-error" />;
  if (!current.data) return null;
  const { revision, kernelVersion, config } = current.data;
  const modelOptions = [{ value: '', label: '（未设置）' }, ...(models.data ?? []).map((m) => ({ value: m.name, label: `${m.name}（${m.backend}${m.egress ? '，出域' : ''}）` }))];
  const save = async (v: { presets: string; orchestrator?: string; executor?: string; toolAllowlist: string; defaultScope: 'own' | 'space'; defaultPurpose: SpaceConfig['defaultPurpose'] }) => {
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
    const next: SpaceConfig = {
      presets: (v.presets ?? '').split(',').map((p) => p.trim()).filter(Boolean),
      modelRoute: { ...(v.orchestrator ? { orchestrator: v.orchestrator } : {}), ...(v.executor ? { executor: v.executor } : {}) },
      toolAllowlist,
      defaultScope: v.defaultScope,
      defaultPurpose: v.defaultPurpose,
    };
    setConflict(false);
    try {
      await admin.putSpaceConfig(spaceId, revision, next);
      void qc.invalidateQueries({ queryKey: ['admin', 'config', spaceId] });
      void qc.invalidateQueries({ queryKey: ['admin', 'spaces'] });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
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
      <Form
        key={revision}
        layout="vertical"
        disabled={!canWrite}
        initialValues={{
          presets: config.presets.join(', '),
          orchestrator: config.modelRoute.orchestrator ?? '',
          executor: config.modelRoute.executor ?? '',
          toolAllowlist: Object.entries(config.toolAllowlist)
            .map(([r, t]) => `${r}: ${t.join(', ')}`)
            .join('\n'),
          defaultScope: config.defaultScope,
          defaultPurpose: config.defaultPurpose,
        }}
        onFinish={(v) => void save(v as never)}
      >
        <Form.Item label="可用 preset（逗号分隔；步骤 6.2 生效）" name="presets">
          <Input />
        </Form.Item>
        <Space>
          <Form.Item label="编排模型" name="orchestrator">
            <Select style={{ minWidth: 200 }} options={modelOptions} />
          </Form.Item>
          <Form.Item label="执行模型" name="executor">
            <Select style={{ minWidth: 200 }} options={modelOptions} />
          </Form.Item>
        </Space>
        <Form.Item label="按角色的工具白名单（每行：角色: 工具1, 工具2；步骤 3.1 生效）" name="toolAllowlist">
          <Input.TextArea autoSize={{ minRows: 2, maxRows: 8 }} />
        </Form.Item>
        <Form.Item label="默认数据范围" name="defaultScope">
          <Radio.Group options={[{ label: '本人负责', value: 'own' }, { label: '本空间', value: 'space' }]} />
        </Form.Item>
        <Form.Item label="默认用途" name="defaultPurpose">
          <Radio.Group options={[{ label: '临床诊疗', value: 'clinical' }, { label: '质控审计', value: 'qc_audit' }, { label: '科研', value: 'research' }]} />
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
  const [open, setOpen] = useState<{ id: string; name: string; tab: 'config' | 'members' }>();
  const [name, setName] = useState('');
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
          <Space.Compact>
            <Input size="small" placeholder="新空间名称" value={name} onChange={(e) => setName(e.target.value)} />
            <Button size="small" type="primary" disabled={name.trim() === ''} onClick={() => void attempt(() => admin.createSpace(name.trim())).then(() => (setName(''), refresh()))}>
              创建空间
            </Button>
          </Space.Compact>
        ) : null}
      </Space>
      <Table
        rowKey="id"
        size="small"
        dataSource={rows}
        pagination={{ pageSize: 20 }}
        columns={[
          { title: '名称', dataIndex: 'name' },
          ...(isAdmin
            ? [
                { title: '状态', dataIndex: 'status', render: (s: string) => <Tag color={s === 'active' ? 'green' : 'default'}>{STATUS_TEXT[s]}</Tag> },
                { title: '配置版本', dataIndex: 'configRevision' },
                {
                  title: '内核版本',
                  render: (_: unknown, s: SpaceDto) => (
                    <Select
                      size="small"
                      aria-label={`${s.name} 的内核版本`}
                      style={{ minWidth: 150 }}
                      value={s.kernelVersion ?? kernels.data?.production}
                      options={(kernels.data?.versions ?? []).map((v) => ({ value: v, label: v === kernels.data?.production ? `${v}（生产）` : v }))}
                      onChange={(v: string) => void attempt(() => admin.setSpaceKernel(s.id, v)).then(refresh)}
                    />
                  ),
                },
              ]
            : []),
          {
            title: '操作',
            render: (_: unknown, s: { id: string; name: string; status?: string }) => (
              <Space>
                <Button size="small" type="link" onClick={() => setOpen({ id: s.id, name: s.name, tab: 'config' })}>
                  配置
                </Button>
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
      <Drawer open={open !== undefined} width={560} title={open ? `${open.name} · ${open.tab === 'config' ? '配置' : '成员'}` : ''} onClose={() => setOpen(undefined)} destroyOnHidden>
        {open?.tab === 'config' ? <SpaceConfigForm spaceId={open.id} canWrite /> : null}
        {open?.tab === 'members' ? <SpaceMembers spaceId={open.id} isAdmin={isAdmin} /> : null}
      </Drawer>
    </div>
  );
}
