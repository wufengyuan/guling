// Spec 056 package A (module 12): runtime pool and versions. Instances (embedded), the kernel versions with their
// capabilities by name (never branching on a version number) and each space's version (switched through the existing
// PUT /api/admin/spaces/{id}/kernel), and the configuration Guling derives for a space ("下发配置"), computed from
// Guling's own settings — never from DSH_HOME.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Descriptions, Empty, Select, Space, Table, Tabs, Tag, Typography } from 'antd';
import { useState } from 'react';
import { admin } from '../../api/admin.ts';
import { governanceApi, type RuntimeOverview } from '../../api/governance.ts';
import { displayText } from '../../text/invisible.ts';
import { InstancesPage } from '../InstancesPage.tsx';
import { attempt, kernelChoice } from '../shared.tsx';
import { ReadError, useManagedSpaces } from './common.tsx';

/** Chinese labels of KernelCapabilities names (unknown names are shown as they are). */
export const CAPABILITY_TEXT: Record<string, string> = {
  perSessionWorkingDirectory: '每会话独立工作目录',
  contextPropagation: '上下文令牌传递方式',
  perSessionModel: '每会话切换模型',
  cancel: '取消回合',
  resume: '重启后恢复会话',
  externalPermissionRequests: '原生权限请求',
  subagentsInheritSessionTools: '子 agent 继承会话工具',
  instructionFiles: '分层 AGENTS.md',
  healthCheck: '健康检查',
  instructionBudgetBytes: '指令文件字节上限',
  personalComposition: '个人实例能力集',
  profilePreparation: 'profile 准备方式',
  externalProfileDir: '外部 profile 挂载',
  permissionForwarding: '权限请求转交',
  authoringComposition: '创作实例能力集',
  promptImages: '图片输入',
};
const LAYER_TEXT: Record<string, string> = { tenant: '租户', space: '空间' };

const value = (v: boolean | string | number | null | undefined) =>
  v === true ? <Tag color="green">是</Tag> : v === false ? <Tag>否</Tag> : v === null || v === undefined ? '—' : <Typography.Text code>{String(v)}</Typography.Text>;

function Versions({ canSwitch }: { canSwitch: boolean }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['governance', 'runtime'], queryFn: governanceApi.runtime, retry: false });
  if (q.isError) return <ReadError query={q} />;
  const v: RuntimeOverview | undefined = q.data;
  if (v === undefined) return null;
  const names = [...new Set(v.versions.flatMap((x) => x.capabilities.map((c) => c.name)))];
  const switchTo = (spaceId: string, kernelVersion: string | null) =>
    void attempt(() => admin.setSpaceKernel(spaceId, kernelVersion)).then(() => {
      void qc.invalidateQueries({ queryKey: ['governance', 'runtime'] });
      void qc.invalidateQueries({ queryKey: ['governance', 'kernel-profile'] });
      void qc.invalidateQueries({ queryKey: ['admin', 'spaces'] });
    });
  return (
    <div data-testid="runtime-versions">
      <Typography.Title level={5}>各版本能力</Typography.Title>
      <Table
        size="small"
        rowKey="name"
        pagination={false}
        data-testid="capability-table"
        dataSource={names.map((name) => ({ name }))}
        columns={[
          { title: '能力', dataIndex: 'name', render: (n: string) => <><div>{CAPABILITY_TEXT[n] ?? n}</div><Typography.Text type="secondary" style={{ fontSize: 12 }}>{n}</Typography.Text></> },
          ...v.versions.map((ver) => ({
            title: <>{ver.version}{ver.production ? <Tag color="blue" style={{ marginLeft: 6 }}>生产</Tag> : null}</>,
            key: ver.version,
            render: (_: unknown, r: { name: string }) => value(ver.capabilities.find((c) => c.name === r.name)?.value),
          })),
        ]}
      />
      <Typography.Title level={5} style={{ marginTop: 16 }}>空间的内核版本</Typography.Title>
      <Table
        size="small"
        rowKey="spaceId"
        pagination={false}
        data-testid="runtime-spaces"
        dataSource={v.spaces}
        columns={[
          { title: '空间', dataIndex: 'spaceName', render: (n: string) => displayText(n) },
          {
            title: '内核版本', key: 'kernel',
            render: (_: unknown, s: RuntimeOverview['spaces'][number]) => {
              const k = kernelChoice(s.pinned ? s.kernelVersion : null, v.versions.map((x) => x.version), v.versions.find((x) => x.production)?.version);
              return canSwitch && s.status === 'active' ? (
                <Select
                  size="small"
                  style={{ width: 220 }}
                  value={k.value}
                  aria-label={`${s.spaceName} 内核版本`}
                  onChange={(ver: string) => switchTo(s.spaceId, k.toApi(ver))}
                  options={k.options}
                />
              ) : <>{s.kernelVersion}{s.pinned ? null : <Typography.Text type="secondary">（随生产版本）</Typography.Text>}</>;
            },
          },
          { title: '运行中的个人实例', dataIndex: 'personalInstances' },
        ]}
      />
      {v.instances.length > 0 ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 8 }} data-testid="runtime-instances">
          运行中的实例：{v.instances.map((i) => `${i.kernelVersion} 共享 ${i.shared} · 个人 ${i.personal}`).join('；')}
        </Typography.Paragraph>
      ) : null}
      <Typography.Paragraph type="secondary">切换版本后，新会话进入新版本的实例；空闲的旧实例随后退出。</Typography.Paragraph>
    </div>
  );
}

function Patch({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const { spaces } = useManagedSpaces(isAdmin, ownedSpaces);
  const [picked, setPicked] = useState<string>();
  const spaceId = picked ?? spaces[0]?.id;
  const q = useQuery({ queryKey: ['governance', 'kernel-profile', spaceId], queryFn: () => governanceApi.kernelProfile(spaceId!), enabled: spaceId !== undefined, retry: false });
  if (spaces.length === 0) return <Empty description="没有可查看的空间" />;
  const s = q.data;
  return (
    <div data-testid="kernel-profile">
      <Space style={{ marginBottom: 12 }}>
        <span>空间</span>
        <Select style={{ width: 240 }} value={spaceId} onChange={setPicked} options={spaces.map((x) => ({ value: x.id, label: displayText(x.name) }))} aria-label="下发配置的空间" />
      </Space>
      {q.isError ? <ReadError query={q} /> : null}
      {s ? (
        <Descriptions size="small" column={1} bordered>
          <Descriptions.Item label="内核版本">{s.kernelVersion}</Descriptions.Item>
          <Descriptions.Item label="启用的能力">{s.capabilities.length === 0 ? '—' : s.capabilities.map((c) => <Tag key={c}>{CAPABILITY_TEXT[c] ?? c}</Tag>)}</Descriptions.Item>
          <Descriptions.Item label="个人组合基础行">{s.baseRows === null ? '该版本没有个人组合' : s.baseRows.length === 0 ? '—' : s.baseRows.map((r) => <Tag key={r}>{displayText(r)}</Tag>)}</Descriptions.Item>
          <Descriptions.Item label="已安装插件">{s.plugins.length === 0 ? '—' : s.plugins.map((p) => <Tag key={p}>{displayText(p)}</Tag>)}</Descriptions.Item>
          <Descriptions.Item label="模型">{s.models.map((m) => <Tag key={m} color={m === s.defaultModel ? 'blue' : undefined}>{displayText(m)}{m === s.defaultModel ? '（缺省）' : ''}</Tag>)}</Descriptions.Item>
          <Descriptions.Item label="本地工具">{s.localTools ? '开启' : '关闭'}</Descriptions.Item>
          <Descriptions.Item label="AGENTS.md 各层">
            {s.instructions.map((i) => <div key={i.layer}>{LAYER_TEXT[i.layer] ?? i.layer}：{i.present ? `有内容（${i.chars} 字）` : '无内容'}</div>)}
          </Descriptions.Item>
        </Descriptions>
      ) : null}
      <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
        摘要由古灵自己的配置计算（模型路由、空间配置、偏好文本、已安装插件），不读取内核目录中的任何文件；成员个人层按成员各不相同，不在此显示。
      </Typography.Paragraph>
    </div>
  );
}

export function RuntimePage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  return (
    <div data-testid="runtime-page">
      <Typography.Title level={4} className="gl-serif" style={{ marginTop: 0 }}>运行时与版本</Typography.Title>
      <Tabs
        defaultActiveKey="versions"
        items={[
          ...(isAdmin ? [{ key: 'instances', label: '实例', children: <InstancesPage /> }] : []),
          { key: 'versions', label: 'DSH 版本', children: <Versions canSwitch={isAdmin} /> },
          { key: 'patch', label: '下发配置（patch）', children: <Patch isAdmin={isAdmin} ownedSpaces={ownedSpaces} /> },
        ]}
      />
    </div>
  );
}
