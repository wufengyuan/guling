import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Input, Radio, Select, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { consoleApi, type SpaceDataPlugin } from '../../api/admin-console.ts';
import { displayText } from '../../text/invisible.ts';
import { attemptOk } from '../shared.tsx';
import { roleModeOf, roleSetOf, type RoleMode } from './tightening.ts';

const PURPOSE_TEXT: Record<string, string> = { clinical: '临床', qc_audit: '质控', research: '科研' };
const rolesText = (r: string[] | null) => (r === null ? '不限' : r.length === 0 ? '全部禁止' : r.join('、'));

function NarrowEditor({ spaceId, p, onDone }: { spaceId: string; p: SpaceDataPlugin; onDone: () => void }) {
  const [mode, setMode] = useState<RoleMode>(roleModeOf(p.roles));
  const [roles, setRoles] = useState((p.roles ?? []).join(', '));
  return (
    <Space data-testid="narrow-editor">
      <Radio.Group size="small" value={mode} onChange={(e) => setMode(e.target.value as RoleMode)} options={[{ value: 'any', label: '不限' }, { value: 'some', label: '指定角色' }, { value: 'none', label: '全部禁止' }]} />
      {mode === 'some' ? <Input size="small" aria-label="本空间角色" value={roles} onChange={(e) => setRoles(e.target.value)} style={{ width: 160 }} placeholder="如 doctor" /> : null}
      <Button size="small" onClick={() => void attemptOk(() => consoleApi.putSpaceRoles(spaceId, p.installId, { roles: roleSetOf(mode, roles.split(/[,，]/).map((x) => x.trim()).filter(Boolean)) })).then((ok) => ok && onDone())} data-testid="narrow-save">保存</Button>
    </Space>
  );
}

/**
 * Spec 045 AC11: the data plugins covering a space the caller owns — confirmed tools (name, level, purposes), the ceiling
 * (read only here) and this space's narrowing within it.
 */
export function SpaceDataPlugins({ spaces }: { spaces: { id: string; name: string }[] }) {
  const qc = useQueryClient();
  const [spaceId, setSpaceId] = useState(spaces[0]?.id);
  const q = useQuery({ queryKey: ['console', 'space-data-plugins', spaceId], queryFn: () => consoleApi.spaceDataPlugins(spaceId!), enabled: spaceId !== undefined, retry: false });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console', 'space-data-plugins'] });
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>空间数据插件</Typography.Title>
        <Select aria-label="空间" style={{ width: 200 }} value={spaceId} onChange={setSpaceId} options={spaces.map((s) => ({ value: s.id, label: displayText(s.name, 40) }))} />
      </Space>
      {q.isError ? <Alert type="error" showIcon title={q.error instanceof Error ? q.error.message : '读取失败'} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} data-testid="space-data-error" /> : (
        <Table<SpaceDataPlugin> rowKey="installId" size="small" loading={q.isLoading} pagination={false} dataSource={q.data ?? []} data-testid="space-data-plugins"
          columns={[
            { title: '数据插件', render: (_: unknown, p: SpaceDataPlugin) => (p.title === null ? <span className="gl-mono">{p.installId.slice(0, 8)}</span> : displayText(p.title, 60)) },
            { title: '已确认工具', render: (_: unknown, p: SpaceDataPlugin) => p.tools.map((t) => <Tag key={`${t.server}/${t.tool}`}>{t.tool} · {t.level} · {t.purposes.map((x) => PURPOSE_TEXT[x] ?? x).join('、')}</Tag>) },
            { title: '禁用', render: (_: unknown, p: SpaceDataPlugin) => (p.disabled ? <Tag color="red">已禁用</Tag> : '—') },
            { title: '角色上限', render: (_: unknown, p: SpaceDataPlugin) => rolesText(p.ceilingRoles) },
            { title: '本空间收窄', render: (_: unknown, p: SpaceDataPlugin) => <NarrowEditor spaceId={spaceId!} p={p} onDone={refresh} /> },
            { title: '生效角色', render: (_: unknown, p: SpaceDataPlugin) => rolesText(p.effectiveRoles) },
          ]} />
      )}
    </div>
  );
}
