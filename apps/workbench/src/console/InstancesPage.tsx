import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Popconfirm, Table, Tag, Typography } from 'antd';
import { admin, type Instance } from '../api/admin.ts';
import { INSTANCE_TEXT, attempt } from './shared.tsx';

const PURPOSE: Record<string, string> = { clinical: '临床', qc_audit: '质控', research: '科研' };

/**
 * Spec 007 AC6: instances and restart (= drain). Kernel versions are switched per space in the space list.
 * Spec 039 AC11: personal instances (member, purpose, data kept), stop and restart, and the quota summary.
 */
export function InstancesPage() {
  const qc = useQueryClient();
  const instances = useQuery({ queryKey: ['admin', 'instances'], queryFn: admin.instances, refetchInterval: 15_000 });
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">
        内核实例
      </Typography.Title>
      {instances.data !== undefined && (
        <Typography.Paragraph type="secondary">
          个人实例：运行 {instances.data.personalQuota.running} / 租户上限 {instances.data.personalQuota.tenantMax}，每成员上限 {instances.data.personalQuota.memberMax}
          {Object.entries(instances.data.personalQuota.refused).map(([k, n]) => `；${k === 'personal-capacity' ? '容量不足拒绝' : k === 'personal-instance-limit' ? '名额拒绝' : k} ${n} 次`).join('')}
        </Typography.Paragraph>
      )}
      <Table<Instance>
        rowKey="id"
        size="small"
        dataSource={instances.data?.instances ?? []}
        pagination={false}
        columns={[
          { title: '实例', dataIndex: 'id', render: (id: string) => <span className="gl-mono">{id}</span> },
          { title: '内核版本', dataIndex: 'kernelVersion' },
          { title: '方言', dataIndex: 'dialect' },
          { title: '状态', dataIndex: 'status', render: (s: string) => <Tag color={s === 'ready' ? 'green' : s === 'failed' ? 'error' : 'default'}>{INSTANCE_TEXT[s] ?? s}</Tag> },
          { title: '会话数', dataIndex: 'activeSessions' },
          { title: '类别', dataIndex: 'instanceClass', render: (c: string | undefined, i: Instance) => (c === 'personal' ? `个人 · ${PURPOSE[i.purpose ?? ''] ?? ''}${i.dataRetained === true && i.status === 'stopped' ? ' · 数据保留' : ''}` : c === 'trial' ? '试跑' : '空间') },
          {
            title: '操作',
            render: (_: unknown, i: Instance) =>
              i.instanceClass === 'personal' ? (
                i.status === 'ready' ? (
                  <>
                    <Popconfirm title="停止后数据保留，进行中的回合被取消。确定？" onConfirm={() => void attempt(() => admin.stopInstance(i.id)).then(() => qc.invalidateQueries({ queryKey: ['admin', 'instances'] }))}>
                      <Button size="small" type="link">
                        停止
                      </Button>
                    </Popconfirm>
                    <Popconfirm title="以当前组合重启并保留数据，进行中的回合被取消。确定？" onConfirm={() => void attempt(() => admin.restartInstance(i.id)).then(() => qc.invalidateQueries({ queryKey: ['admin', 'instances'] }))}>
                      <Button size="small" type="link">
                        重启
                      </Button>
                    </Popconfirm>
                  </>
                ) : null
              ) : i.status === 'ready' ? (
                <Popconfirm title="重启即排空：新会话进入新实例，存量会话结束后回收。确定？" onConfirm={() => void attempt(() => admin.restartInstance(i.id)).then(() => qc.invalidateQueries({ queryKey: ['admin', 'instances'] }))}>
                  <Button size="small" type="link">
                    重启
                  </Button>
                </Popconfirm>
              ) : null,
          },
        ]}
      />
    </div>
  );
}
