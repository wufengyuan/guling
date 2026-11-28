// Spec 056 package A (module 2): the data access policy, read-only — purpose × level as registered by the platform, the
// spaces' purposes, and the access grants as an embedded tab. Editing the policy needs a security review (not here).
import { useQuery } from '@tanstack/react-query';
import { Descriptions, Table, Tabs, Tag, Typography } from 'antd';
import { governanceApi, type AccessPolicyView } from '../../api/governance.ts';
import { displayText } from '../../text/invisible.ts';
import { GrantsPage } from '../GrantsPage.tsx';
import { PURPOSE_TEXT, ReadError } from './common.tsx';

const yes = (v: boolean) => (v ? <Tag color="green">是</Tag> : <Tag>否</Tag>);
const WRITE_TEXT: Record<string, string> = { needs_approval: '需审批', deny: '拒绝' };
const HANDLE_TEXT: Record<string, string> = { allow: '允许', deny: '拒绝' };
const REVEAL_TEXT: Record<string, string> = { identifiers: '可显示真实标识', none: '不可' };

function Policy() {
  const q = useQuery({ queryKey: ['governance', 'access-policy'], queryFn: governanceApi.accessPolicy, retry: false });
  if (q.isError) return <ReadError query={q} />;
  const v: AccessPolicyView | undefined = q.data;
  if (v === undefined) return null;
  return (
    <div data-testid="access-policy">
      <Descriptions size="small" column={2} bordered style={{ marginBottom: 16 }}>
        <Descriptions.Item label="策略版本">v{v.version}</Descriptions.Item>
        <Descriptions.Item label="会话可见级别上限">{v.kernelMaxLevel}</Descriptions.Item>
        <Descriptions.Item label="域内执行者上限">{v.executorMaxLevel}</Descriptions.Item>
        <Descriptions.Item label="L3 自由文本可回到可能出域的父会话">{yes(v.l3FreeTextToEgressParent)}</Descriptions.Item>
      </Descriptions>
      <Typography.Title level={5}>用途 × 级别</Typography.Title>
      <Table
        size="small"
        rowKey="purpose"
        pagination={false}
        dataSource={v.purposes}
        data-testid="policy-purposes"
        columns={[
          { title: '用途', dataIndex: 'purpose', render: (p: string) => PURPOSE_TEXT[p] ?? p },
          { title: '可见级别上限', dataIndex: 'maxLevel', render: (l: string) => <Tag color="blue">{l}</Tag> },
          { title: '执行者上限', dataIndex: 'domainMaxLevel' },
          { title: '写操作', dataIndex: 'write', render: (w: string) => WRITE_TEXT[w] ?? w },
          { title: '句柄参数', dataIndex: 'handleArgs', render: (h: string) => HANDLE_TEXT[h] ?? h },
          { title: '可紧急访问', dataIndex: 'breakGlass', render: yes },
          { title: '显示真实值', dataIndex: 'reveal', render: (r: string) => REVEAL_TEXT[r] ?? r },
        ]}
      />
      <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
        策略由平台登记并随版本发布，这里只读；修改须经安全审查。
      </Typography.Paragraph>
      <Typography.Title level={5}>空间用途</Typography.Title>
      <Table
        size="small"
        rowKey="spaceId"
        pagination={false}
        dataSource={v.spaces}
        data-testid="policy-spaces"
        columns={[
          { title: '空间', dataIndex: 'spaceName', render: (n: string, r) => <>{displayText(n)}{r.status === 'disabled' ? <Tag style={{ marginLeft: 8 }}>已停用</Tag> : null}</> },
          { title: '缺省用途', dataIndex: 'defaultPurpose', render: (p: string) => PURPOSE_TEXT[p] ?? p },
          { title: '可见级别上限', dataIndex: 'maxLevel' },
          { title: '紧急访问时长上限', dataIndex: 'breakGlassMaxMinutes', render: (m: number) => (m === 0 ? '不允许' : `${m} 分钟`) },
          { title: '接受其他空间申请授权', dataIndex: 'grantRequestsAllowed', render: yes },
        ]}
      />
    </div>
  );
}

export function DataPolicyPage({ showGrants }: { showGrants: boolean }) {
  return (
    <div data-testid="data-policy-page">
      <Typography.Title level={4} className="gl-serif" style={{ marginTop: 0 }}>数据权限策略</Typography.Title>
      <Tabs
        items={[
          { key: 'policy', label: '策略', children: <Policy /> },
          ...(showGrants ? [{ key: 'grants', label: '访问授权', children: <GrantsPage /> }] : []),
        ]}
      />
    </div>
  );
}
