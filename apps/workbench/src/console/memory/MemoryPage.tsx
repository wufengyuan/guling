// Spec 056 package C (module 10): 记忆管理 — four scopes as four tabs. 租户 / 空间: the 偏好与约定 text and the memory
// items (candidates confirmed by the scope's manager). 成员: item counts per member only (never content). 对象: not open
// (entity handles and encrypted storage, spec 032). Display only: the server decides every request.
import { useQuery } from '@tanstack/react-query';
import { Alert, Empty, Select, Space, Table, Tabs, Tag } from 'antd';
import { useState } from 'react';
import { admin } from '../../api/admin.ts';
import { memoryApi } from '../../api/memory.ts';
import { displayText } from '../../text/invisible.ts';
import { InstructionsEditor } from './InstructionsEditor.tsx';
import { MemoryList } from './MemoryList.tsx';

type SpaceRef = { id: string; name: string };

const badge = (n: number | undefined) => (n !== undefined && n > 0 ? <Tag color="orange" style={{ marginLeft: 6 }}>{n}</Tag> : null);

function SpaceTab({ spaces, pending }: { spaces: SpaceRef[]; pending: Map<string, number> }) {
  const [picked, setPicked] = useState<string>();
  const spaceId = picked ?? spaces[0]?.id;
  if (spaceId === undefined) return <Empty description="没有可管理的空间" />;
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <span>空间</span>
        <Select
          style={{ width: 260 }}
          value={spaceId}
          onChange={setPicked}
          aria-label="空间"
          options={spaces.map((s) => ({ value: s.id, label: `${displayText(s.name, 60)}${(pending.get(s.id) ?? 0) > 0 ? `（待确认 ${pending.get(s.id)}）` : ''}` }))}
        />
      </Space>
      <InstructionsEditor key={`i-${spaceId}`} scope="space" scopeId={spaceId} canEdit />
      <MemoryList key={`m-${spaceId}`} scope="space" spaceId={spaceId} canManage title="空间记忆" />
    </div>
  );
}

function MemberTab({ isAdmin }: { isAdmin: boolean }) {
  const summary = useQuery({ queryKey: ['memory', 'summary'], queryFn: memoryApi.summary, retry: false, enabled: isAdmin });
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false, enabled: isAdmin });
  if (!isAdmin) return <Alert type="info" showIcon message="成员记忆只属于成员本人；只有租户管理员可以查看每位成员的条目数。" />;
  if (summary.isError || members.isError) return <Alert type="error" showIcon message="读取失败" />;
  const counts = new Map((summary.data?.members ?? []).map((m) => [m.memberId, m.count]));
  const rows = (members.data ?? []).map((m) => ({ id: m.id, name: m.displayName, login: m.login, count: counts.get(m.id) ?? 0 }));
  return (
    <div data-testid="memory-members">
      <Alert type="info" showIcon style={{ marginBottom: 12 }} message="成员记忆只属于成员本人（在工作台 设置 › 我的记忆 中管理），这里只显示条目数，不显示内容。" />
      <Table
        size="small"
        rowKey="id"
        loading={summary.isLoading || members.isLoading}
        dataSource={rows}
        pagination={{ pageSize: 20 }}
        columns={[
          { title: '成员', dataIndex: 'name', render: (v: string, r) => `${displayText(v, 40)}（${displayText(r.login, 40)}）` },
          { title: '记忆条目数', dataIndex: 'count', width: 140 },
        ]}
      />
    </div>
  );
}

export function MemoryPage({ tenantId, isAdmin, ownedSpaces }: { tenantId: string; isAdmin: boolean; ownedSpaces: SpaceRef[] }) {
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin });
  const spaces: SpaceRef[] = isAdmin ? (all.data ?? []).filter((s) => s.status === 'active') : ownedSpaces;
  const summary = useQuery({ queryKey: ['memory', 'summary'], queryFn: memoryApi.summary, retry: false });
  const pending = new Map((summary.data?.spaceCandidates ?? []).map((s) => [s.spaceId, s.count]));
  const spacePending = [...pending.values()].reduce((a, b) => a + b, 0);
  return (
    <div data-testid="memory-page">
      <Tabs
        defaultActiveKey={isAdmin ? 'tenant' : 'space'}
        items={[
          {
            key: 'tenant',
            label: <span>租户{badge(summary.data?.tenantCandidates)}</span>,
            children: (
              <div>
                <InstructionsEditor scope="tenant" scopeId={tenantId} canEdit={isAdmin} />
                <MemoryList scope="tenant" canManage={isAdmin} title="租户记忆" />
              </div>
            ),
          },
          { key: 'space', label: <span>空间{badge(spacePending)}</span>, children: <SpaceTab spaces={spaces} pending={pending} /> },
          { key: 'member', label: '成员', children: <MemberTab isAdmin={isAdmin} /> },
          {
            key: 'object',
            label: '对象',
            children: <Alert data-testid="memory-object" type="warning" showIcon message="未开放" description="对象记忆（关于某位患者或某个对象的记忆）需要实体句柄与加密存储，只能经记忆工具与权限检查读取，不进 AGENTS.md；当前版本未开放。" />,
          },
        ]}
      />
    </div>
  );
}
