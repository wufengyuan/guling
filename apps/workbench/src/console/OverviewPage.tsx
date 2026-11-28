// Spec 056 package A: "控制面总览" — the twelve modules of the control plane as cards (name, sub items, status, one or
// two live counts, a link). Counts are composed in the browser from each module's existing list calls; a failed read
// shows "读取失败" on that card (never 0), and a count the caller may not read shows "—" without any request.
import { useQueries, type UseQueryOptions } from '@tanstack/react-query';
import { Card, Col, Row, Tag, Typography } from 'antd';
import type { ReactNode } from 'react';
import { admin } from '../api/admin.ts';
import { consoleApi } from '../api/admin-console.ts';
import { api } from '../api/client.ts';
import { dataGateway } from '../api/data-gateway.ts';
import { governanceApi } from '../api/governance.ts';
import { kbApi } from '../api/knowledge.ts';
import { memoryApi } from '../api/memory.ts';
import { evaluationApi } from '../api/evaluation.ts';
import { artifactsApi } from '../api/artifacts.ts';
import { useManagedSpaces } from './governance/common.tsx';
import { consoleHash, type ConsolePage } from './route.ts';

/** One live count (`enabled` false shows "—" and makes no request), or a value known without a request. */
export type OverviewCount =
  | { label: string; enabled: boolean; query: UseQueryOptions<unknown, Error, unknown, readonly unknown[]>; pick(data: unknown): number | string }
  | { label: string; value: number | string };

export interface OverviewCard {
  /** Module number on the architecture diagram (1–12). */
  n: number;
  title: string;
  items: string;
  status: 'done' | 'partial' | 'building';
  counts: OverviewCount[];
  /** Page opened from the card (when the caller may open it). */
  page?: ConsolePage;
}

export interface OverviewAccess {
  tenantAdmin: boolean;
  auditor: boolean;
  ownedSpaces: readonly { id: string; name: string }[];
}

const STATUS: Record<OverviewCard['status'], ReactNode> = {
  done: <Tag color="green">可用</Tag>,
  partial: <Tag color="gold">部分</Tag>,
  building: <Tag>建设中</Tag>,
};

const count = <T,>(label: string, enabled: boolean, queryKey: readonly unknown[], queryFn: () => Promise<T>, pick: (d: T) => number | string): OverviewCount => ({
  label, enabled, query: { queryKey, queryFn: queryFn as () => Promise<unknown>, retry: false }, pick: pick as (d: unknown) => number | string,
});

/** "—" when the space has no evaluation set or no finished run yet. */
async function latestPassRate(spaceId: string): Promise<string> {
  const set = (await evaluationApi.sets(spaceId))[0];
  if (set === undefined) return '—';
  const run = (await evaluationApi.runs(set.id)).filter((r) => r.status === 'completed' && r.total > 0).toSorted((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  return run === undefined ? '—' : `${Math.round((run.passed / run.total) * 100)}%`;
}

/**
 * The twelve cards. Modules 6, 8, 9 and 10 are delivered by other work packages of spec 056; their counts are added at
 * integration (this list is the single place to add them).
 */
export function overviewCards(a: OverviewAccess, spaces: readonly { id: string; name: string }[] = a.ownedSpaces): OverviewCard[] {
  // Per-space counts use the first space the caller manages (tenant admins: the first active space).
  const first = spaces.slice(0, 1);
  const isAdmin = a.tenantAdmin;
  const owner = a.ownedSpaces.length > 0;
  const managed = isAdmin || owner;
  return [
    {
      n: 1, title: '组织 · 空间 · 成员', items: '多租户 · RBAC', status: 'done', page: isAdmin ? 'members' : owner ? 'spaces' : 'permissions',
      counts: [
        count('成员', isAdmin, ['admin', 'members'], admin.members, (d) => d.length),
        owner && !isAdmin ? { label: '我负责的空间', value: a.ownedSpaces.length } : count('空间', isAdmin, ['admin', 'spaces'], admin.spaces, (d) => d.filter((s) => s.status === 'active').length),
      ],
    },
    {
      n: 2, title: '数据权限策略', items: '用途 · 范围 · 级别', status: 'done', page: 'data-policy',
      counts: [
        count('策略版本', managed || a.auditor, ['governance', 'access-policy'], governanceApi.accessPolicy, (d) => `v${d.version}`),
        count('待决定的授权申请', managed, ['space-grants', 'managed', 'pending'], () => api.spaceGrants('managed', 'pending'), (d) => d.length),
      ],
    },
    {
      n: 3, title: '插件权限', items: '工具白名单 × 角色', status: 'partial', page: 'plugin-permissions',
      counts: [count('数据插件', isAdmin, ['console', 'data-plugins'], dataGateway.plugins, (d) => d.length)],
    },
    {
      n: 4, title: '插件 · 连接器注册', items: '签名 · 版本 · 分发', status: 'done', page: isAdmin ? 'market-review' : 'installs',
      counts: [count('待审核版本', isAdmin, ['console', 'versions', 'tenant', 'pending-review'], () => consoleApi.versions('tenant', 'pending-review'), (d) => d.filter((v) => v.state === 'pending-review').length)],
    },
    {
      n: 5, title: '模型注册与路由', items: '本地 / 云端 · 密钥', status: 'done', page: 'models',
      counts: [count('模型', managed, ['admin', 'models'], admin.models, (d) => d.length)],
    },
    {
      n: 6, title: '知识库管理', items: '入库 · 版本 · 出处', status: 'done', page: 'knowledge',
      // Spec 056 package B: active documents of the first managed space.
      counts: first.map((s) => count(`文档（${s.name}）`, true, ['kb', 'documents', s.id], () => kbApi.documents(s.id), (d) => d.filter((x) => x.status === 'active').length)),
    },
    {
      n: 7, title: 'Agent 工厂', items: '自建 → 生成 preset', status: 'done', page: 'presets',
      counts: first.map((s) => count(`待审核 agent（${s.name}）`, true, ['preset-reviews', s.id], () => api.presetReviews(s.id), (d) => d.length)),
    },
    {
      n: 8, title: '评测与反馈', items: '评测集 · 回归 · 点评', status: 'done', page: 'evaluation',
      // Spec 056 package D: the latest finished run of the first evaluation set of the first managed space.
      counts: first.map((s) => count(`最近通过率（${s.name}）`, true, ['overview', 'eval-pass-rate', s.id], () => latestPassRate(s.id), (d) => d)),
    },
    {
      n: 9, title: '产物中心', items: '沉淀 · 审核 · 发布', status: 'done', page: 'artifacts',
      counts: [count('待审核产物', managed, ['artifacts', 'review', 'pending'], () => artifactsApi.review({ status: 'pending' }), (d) => d.length)],
    },
    {
      n: 10, title: '记忆管理', items: '四个范围 · 确认 · 删除', status: 'done', page: 'memory',
      // Spec 056 package C: candidates awaiting confirmation in the caller's scopes.
      counts: [count('待确认记忆', managed, ['memory', 'summary'], memoryApi.summary, (d) => (d.tenantCandidates ?? 0) + d.spaceCandidates.reduce((n, s) => n + s.count, 0))],
    },
    {
      n: 11, title: '审批与人工确认', items: '写回 · 紧急访问 · 提问', status: 'done', page: 'approvals',
      counts: [
        count('待处理', managed, ['governance', 'approvals', '', ''], () => governanceApi.approvals(), (d) => d.counts.pending),
        count('逾期', managed, ['governance', 'approvals', '', ''], () => governanceApi.approvals(), (d) => d.overdue),
      ],
    },
    {
      n: 12, title: '运行时池与版本', items: '实例 · patch · DSH 版本', status: 'done', page: 'runtime',
      counts: [
        count('运行中的个人实例', managed, ['governance', 'runtime'], governanceApi.runtime, (d) => d.spaces.reduce((n, s) => n + s.personalInstances, 0)),
        count('可选内核版本', managed, ['governance', 'runtime'], governanceApi.runtime, (d) => d.versions.length),
      ],
    },
  ];
}

export function OverviewPage({ access, allowed, onOpen }: { access: OverviewAccess; allowed: ReadonlySet<ConsolePage>; onOpen(page: ConsolePage): void }) {
  const { spaces } = useManagedSpaces(access.tenantAdmin, access.ownedSpaces);
  const cards = overviewCards(access, spaces);
  // One query per distinct key (two counts of a card often come from the same list call).
  const unique = new Map<string, OverviewCount & { query: UseQueryOptions<unknown, Error, unknown, readonly unknown[]> }>();
  for (const c of cards.flatMap((x) => x.counts)) if (!('value' in c) && c.enabled) unique.set(JSON.stringify(c.query.queryKey), c);
  const keys = [...unique.keys()];
  const results = useQueries({ queries: [...unique.values()].map((c) => c.query) });
  const resultOf = (c: OverviewCount) => ('value' in c ? undefined : results[keys.indexOf(JSON.stringify(c.query.queryKey))]);
  return (
    <div data-testid="overview-page">
      <Typography.Title level={4} className="gl-serif" style={{ marginTop: 0 }}>控制面总览</Typography.Title>
      <Typography.Paragraph type="secondary">古珀控制面的 12 个模块。计数为实时读取；读取失败时显示"读取失败"，没有权限时显示"—"。</Typography.Paragraph>
      <Row gutter={[12, 12]}>
        {cards.map((card) => {
          const open = card.page !== undefined && allowed.has(card.page) ? card.page : undefined;
          return (
            <Col key={card.n} xs={24} md={12} xl={8}>
              <Card
                size="small"
                data-testid={`overview-card-${card.n}`}
                title={<span>{card.n}. {card.title}</span>}
                extra={STATUS[card.status]}
                hoverable={open !== undefined}
                onClick={open === undefined ? undefined : () => onOpen(open)}
                style={{ height: '100%' }}
              >
                <Typography.Text type="secondary">{card.items}</Typography.Text>
                <div style={{ display: 'flex', gap: 24, marginTop: 8, minHeight: 44 }}>
                  {card.counts.length === 0 ? <Typography.Text type="secondary">{card.status === 'building' ? '建设中' : '—'}</Typography.Text> : null}
                  {card.counts.map((c) => {
                    const r = resultOf(c);
                    let shown: ReactNode;
                    if ('value' in c) shown = c.value;
                    else if (!c.enabled || r === undefined) shown = '—';
                    else if (r.isError) shown = <Typography.Text type="danger">读取失败</Typography.Text>;
                    else if (r.data === undefined) shown = '…';
                    else shown = c.pick(r.data);
                    return (
                      <div key={c.label} data-testid="overview-count">
                        <div style={{ fontSize: 12, color: 'var(--ant-color-text-secondary)' }}>{c.label}</div>
                        <div style={{ fontSize: 20 }}>{shown}</div>
                      </div>
                    );
                  })}
                </div>
                {open !== undefined ? <a href={consoleHash({ kind: 'page', page: open })} onClick={(e) => e.stopPropagation()}>进入</a> : null}
              </Card>
            </Col>
          );
        })}
      </Row>
    </div>
  );
}
