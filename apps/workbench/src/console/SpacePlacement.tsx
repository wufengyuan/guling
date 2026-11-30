// Spec 057 P0: create a space or change its name, kind, parent and org binding (tenant admins). The kind rules are the
// server's (organization.yaml); the form only narrows the choices so the common mistakes are not offered.
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Select, TreeSelect } from 'antd';
import { useState } from 'react';
import { ApiError } from '../api/client.ts';
import { organization, SPACE_KIND_TEXT, unitTree, type SpaceKind, type UnitNode } from '../api/organization.ts';

export interface PlacedSpace {
  id: string;
  name: string;
  kind?: SpaceKind;
  parentId?: string | null;
  orgUnitId?: string | null;
}

interface SelectNode {
  value: string;
  title: string;
  children: SelectNode[];
}
const unitOptions = (nodes: UnitNode[]): SelectNode[] => nodes.map((n) => ({ value: n.unit.id, title: n.unit.name, children: unitOptions(n.children) }));

/** Kinds a parent of `kind` may have. */
const PARENT_KINDS: Record<SpaceKind, SpaceKind[]> = { general: [], institution: [], department: ['institution'], team: ['institution', 'department'] };

type Values = { name: string; kind: SpaceKind; parentId?: string; orgUnitId?: string };

export function SpacePlacementForm({ space, spaces, onDone }: { space?: PlacedSpace; spaces: PlacedSpace[]; onDone(): void }) {
  const units = useQuery({ queryKey: ['admin', 'org-units'], queryFn: organization.units });
  const [form] = Form.useForm<Values>();
  const kind = (Form.useWatch('kind', form) ?? space?.kind ?? 'general') as SpaceKind;
  const [error, setError] = useState<string>();
  // A team space keeps its kind; no other space becomes one in the console (members create team spaces themselves).
  const kinds: SpaceKind[] = space?.kind === 'team' ? ['team'] : space === undefined ? ['institution', 'department', 'team', 'general'] : ['institution', 'department', 'general'];
  const parents = spaces.filter((s) => s.id !== space?.id && PARENT_KINDS[kind].includes(s.kind ?? 'general'));
  const submit = async (v: Values) => {
    setError(undefined);
    const input = {
      name: v.name.trim(),
      kind: v.kind,
      parentId: PARENT_KINDS[v.kind].length > 0 ? (v.parentId ?? null) : null,
      orgUnitId: v.kind === 'department' || v.kind === 'institution' ? (v.orgUnitId ?? null) : null,
    };
    try {
      if (space === undefined) await organization.createSpace(input);
      else await organization.setSpacePlacement(space.id, input);
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  };
  return (
    <Form
      form={form}
      layout="vertical"
      initialValues={{ name: space?.name ?? '', kind: space?.kind ?? 'department', parentId: space?.parentId ?? undefined, orgUnitId: space?.orgUnitId ?? undefined }}
      onFinish={(v) => void submit(v)}
      data-testid="space-placement-form"
    >
      {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} data-testid="space-placement-error" /> : null}
      <Form.Item label="名称" name="name" rules={[{ required: true, whitespace: true, message: '请输入空间名称' }, { max: 100, message: '至多 100 个字符' }]}>
        <Input />
      </Form.Item>
      <Form.Item label="类型" name="kind" rules={[{ required: true }]} extra={kind === 'team' ? '团队空间的数据范围固定为「本人负责」，不能开启紧急访问或接入数据插件；创建后不能改为其他类型。' : undefined}>
        <Select aria-label="空间类型" disabled={space?.kind === 'team'} options={kinds.map((k) => ({ value: k, label: SPACE_KIND_TEXT[k] }))} />
      </Form.Item>
      {PARENT_KINDS[kind].length > 0 ? (
        <Form.Item label="上级空间（可选）" name="parentId">
          <Select allowClear aria-label="上级空间" placeholder="不设上级" options={parents.map((s) => ({ value: s.id, label: `${s.name}（${SPACE_KIND_TEXT[s.kind ?? 'general']}）` }))} />
        </Form.Item>
      ) : null}
      {kind === 'department' || kind === 'institution' ? (
        <Form.Item label={kind === 'department' ? '绑定的组织单元' : '组织单元（可选）'} name="orgUnitId" rules={kind === 'department' ? [{ required: true, message: '科室空间须绑定组织单元' }] : []} extra={kind === 'department' ? '一个组织单元至多绑定一个科室空间' : undefined}>
          <TreeSelect allowClear treeDefaultExpandAll aria-label="组织单元" placeholder={(units.data ?? []).length === 0 ? '请先在「组织架构」中建立组织单元' : '选择组织单元'} treeData={unitOptions(unitTree(units.data ?? []))} />
        </Form.Item>
      ) : null}
      <Button type="primary" htmlType="submit">
        {space === undefined ? '创建空间' : '保存'}
      </Button>
    </Form>
  );
}
