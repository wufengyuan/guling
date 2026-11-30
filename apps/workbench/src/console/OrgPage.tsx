// Spec 057 P0: 控制台 › 组织 · 空间 · 成员 › 组织架构. The org tree (院区 / 系统 / 科室 / 病区), members with their unit
// and title, and the tenant switch for member-created team spaces. Tenant admins edit; auditors read. The server decides
// every request (rules, depth, cycles, references); this page only shows its answers.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Empty, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Tree, TreeSelect, Typography } from 'antd';
import { useMemo, useState, type ReactNode } from 'react';
import { admin, type Member } from '../api/admin.ts';
import { ORG_UNIT_KIND_TEXT, organization, unitPath, unitTree, type OrgUnit, type OrgUnitKind, type UnitNode } from '../api/organization.ts';
import { attempt, attemptOk } from './shared.tsx';

type Editing = { mode: 'create'; parentId: string | null } | { mode: 'edit'; unit: OrgUnit };
type UnitForm = { name: string; kind: OrgUnitKind; parentId?: string | null; code?: string; sortOrder?: number };

const KIND_COLOR: Record<OrgUnitKind, string> = { campus: 'purple', division: 'blue', department: 'green', ward: 'gold' };
/** A sensible default kind for a child of `parent` (院区 → 系统 → 科室 → 病区). */
const childKind = (parent: OrgUnit | undefined): OrgUnitKind => (parent === undefined ? 'division' : parent.kind === 'campus' ? 'division' : parent.kind === 'division' ? 'department' : 'ward');

interface SelectNode {
  value: string;
  title: string;
  children: SelectNode[];
}
interface TreeNode {
  key: string;
  title: ReactNode;
  children: TreeNode[];
}
const treeSelectData = (nodes: UnitNode[], exclude?: string): SelectNode[] =>
  nodes.filter((n) => n.unit.id !== exclude).map((n) => ({ value: n.unit.id, title: n.unit.name, children: treeSelectData(n.children, exclude) }));

/** Unit ids of `id` and everything below it. */
function subtree(units: readonly OrgUnit[], id: string): Set<string> {
  const out = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const u of units) {
      if (u.parentId !== null && out.has(u.parentId) && !out.has(u.id)) {
        out.add(u.id);
        grew = true;
      }
    }
  }
  return out;
}

function TitleInput({ member, disabled, onSave }: { member: Member; disabled: boolean; onSave(title: string | null): void }) {
  const stored = member.title ?? '';
  const [value, setValue] = useState(stored);
  const commit = () => {
    if (value.trim() !== stored) onSave(value.trim() === '' ? null : value.trim());
  };
  return <Input size="small" style={{ width: 140 }} value={value} maxLength={30} placeholder="如：主治医师" disabled={disabled} aria-label={`${member.login} 的职称`} onChange={(e) => setValue(e.target.value)} onBlur={commit} onPressEnter={commit} />;
}

export function OrgPage({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const units = useQuery({ queryKey: ['admin', 'org-units'], queryFn: organization.units });
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members });
  const teamSpaces = useQuery({ queryKey: ['admin', 'team-spaces'], queryFn: organization.teamSpaces });
  const [editing, setEditing] = useState<Editing>();
  const [selected, setSelected] = useState<string>();
  const all = useMemo(() => units.data ?? [], [units.data]);
  const tree = useMemo(() => unitTree(all), [all]);
  const refreshUnits = () => void qc.invalidateQueries({ queryKey: ['admin', 'org-units'] });
  const refreshMembers = () => void qc.invalidateQueries({ queryKey: ['admin', 'members'] });

  const save = async (v: UnitForm) => {
    const input = { name: v.name.trim(), kind: v.kind, parentId: v.parentId ?? null, code: v.code?.trim() ? v.code.trim() : null, sortOrder: v.sortOrder ?? 0 };
    const ok = editing?.mode === 'edit' ? await attemptOk(() => organization.updateUnit(editing.unit.id, input)) : await attemptOk(() => organization.createUnit(input));
    if (ok) {
      setEditing(undefined);
      refreshUnits();
    }
  };
  const remove = async (u: OrgUnit) => {
    if (await attemptOk(() => organization.deleteUnit(u.id))) {
      if (selected === u.id) setSelected(undefined);
      refreshUnits();
    }
  };
  const setProfile = (m: Member, patch: { orgUnitId?: string | null; title?: string | null }) =>
    void attempt(() => organization.setMemberProfile(m.id, { orgUnitId: patch.orgUnitId !== undefined ? patch.orgUnitId : (m.orgUnitId ?? null), title: patch.title !== undefined ? patch.title : (m.title ?? null) })).then(refreshMembers);

  const inScope = selected === undefined ? undefined : subtree(all, selected);
  const rows = (members.data ?? []).filter((m) => inScope === undefined || (m.orgUnitId != null && inScope.has(m.orgUnitId)));
  const toTreeData = (nodes: UnitNode[]): TreeNode[] =>
    nodes.map((n) => ({
      key: n.unit.id,
      title: (
        <span data-testid={`org-unit-${n.unit.name}`}>
          {n.unit.name} <Tag color={KIND_COLOR[n.unit.kind]}>{ORG_UNIT_KIND_TEXT[n.unit.kind]}</Tag>
          {canEdit ? (
            <span onClick={(e) => e.stopPropagation()}>
              <Button size="small" type="link" onClick={() => setEditing({ mode: 'create', parentId: n.unit.id })}>
                添加下级
              </Button>
              <Button size="small" type="link" onClick={() => setEditing({ mode: 'edit', unit: n.unit })}>
                编辑
              </Button>
              <Popconfirm title={`删除「${n.unit.name}」？`} description="还有下级单元、成员或绑定的科室空间时不能删除" okText="删除" cancelText="取消" onConfirm={() => void remove(n.unit)}>
                <Button size="small" type="link" danger>
                  删除
                </Button>
              </Popconfirm>
            </span>
          ) : null}
        </span>
      ),
      children: toTreeData(n.children),
    }));

  const parentOf = editing?.mode === 'create' && editing.parentId !== null ? all.find((u) => u.id === editing.parentId) : undefined;
  return (
    <div data-testid="org-page">
      <Space style={{ marginBottom: 12 }} wrap>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          组织架构
        </Typography.Title>
        {canEdit ? (
          <Button size="small" type="primary" onClick={() => setEditing({ mode: 'create', parentId: null })} data-testid="org-add-root">
            新建顶级单元
          </Button>
        ) : null}
        <span style={{ marginLeft: 24 }}>
          <Switch
            size="small"
            checked={teamSpaces.data?.allowed === true}
            disabled={!canEdit || teamSpaces.data === undefined}
            aria-label="允许成员自建团队空间"
            data-testid="team-spaces-switch"
            onChange={(on) => void attempt(() => organization.setTeamSpaces(on)).then(() => void qc.invalidateQueries({ queryKey: ['admin', 'team-spaces'] }))}
          />{' '}
          允许成员自建团队空间
        </span>
      </Space>
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        title="团队空间由成员在工作台「新建空间」创建，创建者成为空间负责人（不能再指定其他负责人或开发者，也不能在其中创作或审核插件）；数据范围固定为「本人负责」，不开放连接器工具与数据插件，不能开启紧急访问。审计员不能自建。科室空间在「空间」页绑定到这里的组织单元。"
      />
      <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
        <Card size="small" title="组织单元" style={{ flex: '0 0 420px' }} extra={selected ? <Button size="small" type="link" onClick={() => setSelected(undefined)}>显示全部成员</Button> : null}>
          {all.length === 0 && !units.isLoading ? (
            <Empty description="还没有组织单元" />
          ) : (
            <Tree blockNode defaultExpandAll key={all.length} selectedKeys={selected ? [selected] : []} treeData={toTreeData(tree)} onSelect={(keys) => setSelected(keys[0] === undefined ? undefined : String(keys[0]))} />
          )}
        </Card>
        <Card size="small" title={selected ? `成员 · ${unitPath(all, selected)}（含下级）` : '成员'} style={{ flex: 1, minWidth: 0 }}>
          <Table<Member>
            rowKey="id"
            size="small"
            loading={members.isLoading}
            dataSource={rows}
            pagination={{ pageSize: 20 }}
            columns={[
              { title: '登录名', dataIndex: 'login' },
              { title: '姓名', dataIndex: 'displayName', render: (n: string, m) => <span style={m.status === 'active' ? undefined : { color: 'var(--muted)' }}>{n}</span> },
              {
                title: '组织单元',
                render: (_: unknown, m) => (
                  <TreeSelect
                    size="small"
                    style={{ minWidth: 200 }}
                    allowClear
                    treeDefaultExpandAll
                    placeholder="未设置"
                    disabled={!canEdit}
                    aria-label={`${m.login} 的组织单元`}
                    value={m.orgUnitId ?? undefined}
                    treeData={treeSelectData(tree)}
                    onChange={(v: string | undefined) => setProfile(m, { orgUnitId: v ?? null })}
                  />
                ),
              },
              { title: '职称', render: (_: unknown, m) => <TitleInput key={`${m.id}-${m.title ?? ''}`} member={m} disabled={!canEdit} onSave={(title) => setProfile(m, { title })} /> },
            ]}
          />
        </Card>
      </div>
      <Modal open={editing !== undefined} title={editing?.mode === 'edit' ? `编辑「${editing.unit.name}」` : parentOf ? `在「${parentOf.name}」下新建` : '新建顶级单元'} footer={null} onCancel={() => setEditing(undefined)} destroyOnHidden>
        {editing ? (
          <Form
            layout="vertical"
            initialValues={editing.mode === 'edit' ? { name: editing.unit.name, kind: editing.unit.kind, parentId: editing.unit.parentId ?? undefined, code: editing.unit.code ?? '', sortOrder: editing.unit.sortOrder } : { kind: childKind(parentOf), parentId: editing.parentId ?? undefined, sortOrder: 0 }}
            onFinish={(v) => void save(v as UnitForm)}
          >
            <Form.Item label="名称" name="name" rules={[{ required: true, whitespace: true, message: '请输入名称' }, { max: 50, message: '至多 50 个字符' }]}>
              <Input placeholder="如：心内科" />
            </Form.Item>
            <Form.Item label="类型" name="kind" rules={[{ required: true }]}>
              <Select options={(Object.keys(ORG_UNIT_KIND_TEXT) as OrgUnitKind[]).map((k) => ({ value: k, label: ORG_UNIT_KIND_TEXT[k] }))} />
            </Form.Item>
            <Form.Item label="上级单元" name="parentId">
              <TreeSelect allowClear treeDefaultExpandAll placeholder="（顶级）" treeData={treeSelectData(tree, editing.mode === 'edit' ? editing.unit.id : undefined)} />
            </Form.Item>
            <Space>
              <Form.Item label="院内编码（可选）" name="code">
                <Input maxLength={32} />
              </Form.Item>
              <Form.Item label="排序" name="sortOrder">
                <InputNumber min={0} max={9999} precision={0} />
              </Form.Item>
            </Space>
            <div>
              <Button type="primary" htmlType="submit">
                保存
              </Button>
            </div>
          </Form>
        ) : null}
      </Modal>
    </div>
  );
}
