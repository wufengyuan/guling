import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Popconfirm, Table, Tag, Typography } from 'antd';
import { admin, type Instance } from '../api/admin.ts';
import { INSTANCE_TEXT, attempt } from './shared.tsx';

/** Spec 007 AC6: instances and restart (= drain). Kernel versions are switched per space in the space list. */
export function InstancesPage() {
  const qc = useQueryClient();
  const instances = useQuery({ queryKey: ['admin', 'instances'], queryFn: admin.instances, refetchInterval: 15_000 });
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">
        内核实例
      </Typography.Title>
      <Table<Instance>
        rowKey="id"
        size="small"
        dataSource={instances.data ?? []}
        pagination={false}
        columns={[
          { title: '实例', dataIndex: 'id', render: (id: string) => <span className="gl-mono">{id}</span> },
          { title: '内核版本', dataIndex: 'kernelVersion' },
          { title: '方言', dataIndex: 'dialect' },
          { title: '状态', dataIndex: 'status', render: (s: string) => <Tag color={s === 'ready' ? 'green' : s === 'failed' ? 'error' : 'default'}>{INSTANCE_TEXT[s] ?? s}</Tag> },
          { title: '会话数', dataIndex: 'activeSessions' },
          {
            title: '操作',
            render: (_: unknown, i: Instance) =>
              i.status === 'ready' ? (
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
