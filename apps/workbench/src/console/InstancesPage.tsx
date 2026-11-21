import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Form, InputNumber, Modal, Popconfirm, Select, Space, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { admin, type Instance } from '../api/admin.ts';
import { consoleApi, type PersonalSettings } from '../api/admin-console.ts';
import { formatDateTime } from '../components/time.ts';
import { displayText } from '../text/invisible.ts';
import { INSTANCE_TEXT, attempt, attemptOk } from './shared.tsx';

const PURPOSE: Record<string, string> = { clinical: '临床', qc_audit: '质控', research: '科研' };
const POLICY: Record<string, string> = { baseline: '基线', personal: '个人', 'personal-no-local-tools': '个人（无本地工具）', authoring: '创作' };
const PHASE: Record<string, string> = { rebuild: '重建', quarantine: '隔离', prepare: '准备', verify: '核对', start: '启动' };
const mib = (b: number | null | undefined) => (b === null || b === undefined ? '—' : `${Math.round(b / 1048576)} MiB`);
const personalLike = (i: Instance) => i.instanceClass === 'personal' || i.instanceClass === 'authoring';

/** AC13: per-member running counts of personal instances (browser-side summary of the instance list). */
export function perMember(instances: readonly Instance[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of instances) if (i.instanceClass === 'personal' && (i.status === 'starting' || i.status === 'ready') && i.memberId) out.set(i.memberId, (out.get(i.memberId) ?? 0) + 1);
  return out;
}

function Settings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['console', 'personal-settings'], queryFn: consoleApi.personalSettings, retry: false });
  if (q.isError) return <Alert type="error" showIcon title={q.error instanceof Error ? q.error.message : '读取失败'} action={<Button size="small" onClick={() => void q.refetch()}>重试</Button>} />;
  if (q.data === undefined) return null;
  const save = (v: PersonalSettings) => void attempt(() => consoleApi.setPersonalSettings({ tenantMax: v.tenantMax ?? null, memberMax: v.memberMax, idleMinutes: v.idleMinutes, diskQuotaMiB: v.diskQuotaMiB ?? null })).then((r) => r && qc.invalidateQueries({ queryKey: ['console', 'personal-settings'] }));
  const { authoringInstancesMax: _a, platformReviewTrialMembers: _l, ...initial } = q.data;
  return (
    <Form layout="inline" initialValues={initial} onFinish={save} style={{ rowGap: 8 }} data-testid="personal-settings">
      <Form.Item name="tenantMax" label="租户上限"><InputNumber min={1} max={1000} placeholder="不限" /></Form.Item>
      <Form.Item name="memberMax" label="每成员上限"><InputNumber min={1} max={20} /></Form.Item>
      <Form.Item name="idleMinutes" label="闲置分钟"><InputNumber min={5} max={240} /></Form.Item>
      <Form.Item name="diskQuotaMiB" label="磁盘配额（MiB）"><InputNumber min={256} max={65536} placeholder="缺省" /></Form.Item>
      <Button type="primary" htmlType="submit">保存设置</Button>
      <Typography.Text type="secondary">新值对之后启动的实例生效。创作实例上限由部署配置决定。</Typography.Text>
    </Form>
  );
}

export const GRANT_CONFIRM = '加入后，该平台管理员可以在本单位的非生产宿主上、在本人的创作实例中运行尚未审核通过的平台插件；这些代码可能经晋升来自其他单位。确定加入？';
export const REVOKE_CONFIRM = '移出后该成员的相关创作实例将立即停止。确定移出？';

/**
 * Spec 049 AC1 / AC6: the tenant's platform review trial list — which platform admins of this tenant may try pending platform
 * versions in their own authoring instances (empty by default). Candidates are the tenant's active members with the
 * platform flag; adding asks to confirm that the code may come from other tenants, removing that the member's affected
 * authoring instances stop at once.
 */
export function PlatformReviewTrialList() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['console', 'personal-settings'], queryFn: consoleApi.personalSettings, retry: false });
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false });
  const [pick, setPick] = useState<string>();
  if (q.data === undefined) return null;
  const list = q.data.platformReviewTrialMembers ?? [];
  const put = (next: string[]) => {
    const d = q.data!;
    return attempt(() => consoleApi.setPersonalSettings({ tenantMax: d.tenantMax ?? null, memberMax: d.memberMax, idleMinutes: d.idleMinutes, diskQuotaMiB: d.diskQuotaMiB ?? null, platformReviewTrialMembers: next })).then((r) => {
      if (r) void qc.invalidateQueries({ queryKey: ['console', 'personal-settings'] });
      return r;
    });
  };
  const byId = new Map((members.data ?? []).map((m) => [m.id, m]));
  const candidates = (members.data ?? []).filter((m) => m.platformAdmin && m.status === 'active' && !list.includes(m.id));
  const add = () => {
    if (pick === undefined) return;
    Modal.confirm({ title: '加入平台审核试用名单', content: GRANT_CONFIRM, okText: '确认加入', cancelText: '取消', okButtonProps: { 'data-testid': 'review-trial-grant-confirm' } as never, onOk: () => void put([...list, pick]).then((ok) => ok && setPick(undefined)) });
  };
  return (
    <div style={{ marginTop: 16 }} data-testid="platform-review-trial-list">
      <Typography.Title level={5}>平台审核试用名单</Typography.Title>
      <Typography.Paragraph type="secondary">名单中的本单位平台管理员可以在本人的创作实例中试用分配给他审核的平台待审插件；缺省为空。</Typography.Paragraph>
      <Table rowKey={(id: string) => id} size="small" pagination={false} dataSource={list} locale={{ emptyText: '名单为空' }}
        columns={[
          { title: '成员', render: (_: unknown, id: string) => displayText(byId.get(id)?.displayName ?? id.slice(0, 8), 40) },
          { title: '登录名', render: (_: unknown, id: string) => <span className="gl-mono">{displayText(byId.get(id)?.login ?? '—', 40)}</span> },
          { title: '操作', render: (_: unknown, id: string) => (
            <Popconfirm title={REVOKE_CONFIRM} okText="移出" onConfirm={() => void put(list.filter((x) => x !== id))} okButtonProps={{ 'data-testid': 'review-trial-revoke-confirm' } as never}>
              <Button size="small" type="link" danger data-testid="review-trial-revoke">移出</Button>
            </Popconfirm>
          ) },
        ]} />
      <Space style={{ marginTop: 8 }}>
        <Select aria-label="加入平台管理员" placeholder="选择本单位的平台管理员" style={{ width: 240 }} value={pick} onChange={setPick} data-testid="review-trial-candidate"
          options={candidates.map((m) => ({ value: m.id, label: `${displayText(m.displayName, 30)}（${displayText(m.login, 30)}）` }))} notFoundContent="没有可加入的平台管理员" />
        <Button disabled={pick === undefined || list.length >= 50} onClick={add} data-testid="review-trial-grant">加入</Button>
      </Space>
    </div>
  );
}

/**
 * Spec 007 AC6 / spec 039 AC11 / spec 045 AC13: personal and authoring instances (member, space, purpose, composition,
 * kernel, policy, domain-only flag, state, memory, disk, start, preparation), stop / restart / reset workspace, the quota
 * summary per member (refuse only — no queue) and the personal instance settings; shared and trial instances apart.
 */
export function InstancesPage() {
  const qc = useQueryClient();
  const instances = useQuery({ queryKey: ['admin', 'instances'], queryFn: admin.instances, refetchInterval: 15_000 });
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false });
  const spaces = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, retry: false });
  const [filter, setFilter] = useState<{ member?: string; space?: string; status?: string }>({});
  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin', 'instances'] });
  const nameOf = (id: string | null | undefined) => displayText(members.data?.find((m) => m.id === id)?.displayName ?? id?.slice(0, 8) ?? '—', 40);
  const spaceOf = (id: string | null | undefined) => displayText(spaces.data?.find((s) => s.id === id)?.name ?? id?.slice(0, 8) ?? '—', 40);
  if (instances.isError) return <Alert type="error" showIcon title={instances.error instanceof Error ? instances.error.message : '读取失败'} action={<Button size="small" onClick={() => void instances.refetch()}>重试</Button>} />;
  const all = instances.data?.instances ?? [];
  const quota = instances.data?.personalQuota;
  const personal = all.filter(personalLike).filter((i) => (filter.member === undefined || i.memberId === filter.member) && (filter.space === undefined || i.spaceId === filter.space) && (filter.status === undefined || i.status === filter.status));
  const shared = all.filter((i) => !personalLike(i));
  const counts = perMember(all);
  const atLimit = quota === undefined ? [] : [...counts].filter(([, n]) => n >= quota.memberMax).map(([m]) => nameOf(m));
  const authoringRunning = all.filter((i) => i.instanceClass === 'authoring' && (i.status === 'starting' || i.status === 'ready')).length;
  const actions = (i: Instance) =>
    i.status === 'ready' ? (
      <Space size={0}>
        <Popconfirm title="停止后数据保留，进行中的回合被取消。确定？" onConfirm={() => void attemptOk(() => admin.stopInstance(i.id)).then(refresh)}>
          <Button size="small" type="link" data-testid="instance-stop">停止</Button>
        </Popconfirm>
        <Popconfirm title="以当前组合重启并保留数据，进行中的回合被取消。确定？" onConfirm={() => void attemptOk(() => admin.restartInstance(i.id)).then(refresh)}>
          <Button size="small" type="link">重启</Button>
        </Popconfirm>
        {i.instanceClass === 'personal' ? (
          <Popconfirm title="重置工作区将清空该成员在本实例中的工作区文件并通知成员，不可恢复。确定？" onConfirm={() => void attemptOk(() => consoleApi.resetWorkspace(i.id)).then(refresh)}>
            <Button size="small" type="link" danger>重置工作区</Button>
          </Popconfirm>
        ) : null}
      </Space>
    ) : null;
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">个人实例与名额</Typography.Title>
      {quota !== undefined ? (
        <Alert type="info" showIcon style={{ marginBottom: 12 }} data-testid="quota-summary"
          title={`个人实例：运行 ${quota.running} / 租户上限 ${quota.tenantMax}，每成员上限 ${quota.memberMax}；创作实例运行 ${authoringRunning}`}
          description={
            <>
              <div>{Object.entries(quota.refused).map(([k, n]) => `${k === 'personal-capacity' ? '容量不足拒绝' : k === 'personal-instance-limit' ? '名额拒绝' : k} ${n} 次`).join('；') || '暂无拒绝'}</div>
              <div>按成员运行数：{[...counts].map(([m, n]) => `${nameOf(m)} ${n}`).join('、') || '—'}{atLimit.length > 0 ? `；已达上限：${atLimit.join('、')}` : ''}</div>
              <div>超出名额时直接拒绝，不排队。</div>
              {quota.tenantMax < quota.running ? <div>当前运行数超过新上限，已运行的实例不受影响。</div> : null}
            </>
          } />
      ) : null}
      <Settings />
      <PlatformReviewTrialList />
      <Space style={{ margin: '12px 0' }} wrap>
        <Select allowClear aria-label="按成员筛选" placeholder="成员" style={{ width: 160 }} onChange={(v) => setFilter({ ...filter, member: v })} options={[...new Set(all.filter(personalLike).map((i) => i.memberId).filter((x): x is string => typeof x === 'string'))].map((m) => ({ value: m, label: nameOf(m) }))} />
        <Select allowClear aria-label="按空间筛选" placeholder="空间" style={{ width: 160 }} onChange={(v) => setFilter({ ...filter, space: v })} options={[...new Set(all.filter(personalLike).map((i) => i.spaceId).filter((x): x is string => typeof x === 'string'))].map((s) => ({ value: s, label: spaceOf(s) }))} />
        <Select allowClear aria-label="按状态筛选" placeholder="状态" style={{ width: 120 }} onChange={(v) => setFilter({ ...filter, status: v })} options={Object.entries(INSTANCE_TEXT).map(([value, label]) => ({ value, label }))} />
      </Space>
      <Table<Instance> rowKey="id" size="small" dataSource={personal} pagination={false} data-testid="personal-instances" scroll={{ x: true }}
        columns={[
          { title: '成员', render: (_: unknown, i: Instance) => nameOf(i.memberId) },
          { title: '空间', render: (_: unknown, i: Instance) => spaceOf(i.spaceId) },
          { title: '用途', render: (_: unknown, i: Instance) => PURPOSE[i.purpose ?? ''] ?? '—' },
          { title: '类别', render: (_: unknown, i: Instance) => (i.instanceClass === 'authoring' ? '创作' : '个人') },
          { title: '组合', render: (_: unknown, i: Instance) => <span className="gl-mono">{i.compositionHash ?? '—'}</span> },
          { title: '内核版本', dataIndex: 'kernelVersion' },
          { title: '能力策略', render: (_: unknown, i: Instance) => POLICY[i.capabilityPolicy ?? ''] ?? '—' },
          { title: '只用域内模型', render: (_: unknown, i: Instance) => (i.domainOnly ? '是' : '否') },
          { title: '状态', render: (_: unknown, i: Instance) => <Tag color={i.status === 'ready' ? 'green' : i.status === 'failed' ? 'error' : 'default'}>{INSTANCE_TEXT[i.status] ?? i.status}</Tag> },
          { title: '内存', render: (_: unknown, i: Instance) => mib(i.memoryBytes) },
          { title: '磁盘', render: (_: unknown, i: Instance) => mib(i.dataUsedBytes) },
          { title: '启动时间', render: (_: unknown, i: Instance) => (i.startedAt ? formatDateTime(i.startedAt) : '—') },
          { title: '准备', render: (_: unknown, i: Instance) => (i.preparation ? `${PHASE[i.preparation.phase] ?? i.preparation.phase} ${i.preparation.step}/${i.preparation.total}` : i.lastRebuild ? `上次重建：${String((i.lastRebuild as { reason?: string }).reason ?? '')}` : '—') },
          { title: '操作', render: (_: unknown, i: Instance) => actions(i) },
        ]} />
      <Typography.Title level={5} style={{ marginTop: 16 }}>共享与试跑实例</Typography.Title>
      <Table<Instance> rowKey="id" size="small" dataSource={shared} pagination={false} data-testid="shared-instances"
        columns={[
          { title: '实例', dataIndex: 'id', render: (id: string) => <span className="gl-mono">{id}</span> },
          { title: '内核版本', dataIndex: 'kernelVersion' },
          { title: '方言', dataIndex: 'dialect' },
          { title: '状态', dataIndex: 'status', render: (s: string) => <Tag color={s === 'ready' ? 'green' : s === 'failed' ? 'error' : 'default'}>{INSTANCE_TEXT[s] ?? s}</Tag> },
          { title: '会话数', dataIndex: 'activeSessions' },
          { title: '类别', render: (_: unknown, i: Instance) => (i.instanceClass === 'trial' ? '试跑' : '空间') },
          {
            title: '操作',
            render: (_: unknown, i: Instance) => (i.status === 'ready' ? (
              <Popconfirm title="重启即排空：新会话进入新实例，存量会话结束后回收。确定？" onConfirm={() => void attemptOk(() => admin.restartInstance(i.id)).then(refresh)}>
                <Button size="small" type="link">重启</Button>
              </Popconfirm>
            ) : null),
          },
        ]} />
    </div>
  );
}
