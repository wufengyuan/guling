// Spec 042 AC3 / AC4: the sidebar "插件" page — header (刷新, 添加插件), the "已安装" and "发现" tabs.
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Dropdown, Empty, Input, Select, Space, Tabs, Tag, Tooltip, message } from 'antd';
import { useEffect, useState } from 'react';
import { authoring } from '../api/authoring.ts';
import { ApiError } from '../api/client.ts';
import { pluginApps, type PluginLoadStatus } from '../api/plugin-apps.ts';
import { market, type EntrySummary, type MyPlugins } from '../api/market.ts';
import { ReviewQueue } from '../authoring/ReviewQueue.tsx';
import { zh } from '../i18n/zh.ts';
import { RestartControl, useMyInstances } from './common.tsx';

const T = zh.wb.plugins;

export function useMyPlugins(spaceId: string, enabled = true) {
  return useQuery({ queryKey: ['my-plugins', spaceId], queryFn: () => market.myPlugins(spaceId), enabled: enabled && spaceId !== '' });
}

type Card = { key: string; packageName?: string; scope: string; title: string; description: string; version: string; status: string; newVersion?: boolean; data?: boolean; open?: { source: string; entryId: string } };

/** Every card of AC3 from `me/plugins` itself: effective, overridden and disabled installs (docs review M1). */
export function installedCards(m: MyPlugins): Card[] {
  const cards: Card[] = [];
  for (const p of m.plugins) {
    cards.push({ key: p.installId, packageName: p.packageName, scope: p.scope, title: p.title ?? p.packageName, description: p.description ?? '', version: p.version, status: p.withdrawn ? 'withdrawn' : (p.status ?? 'active'), newVersion: (p.latestVersion ?? null) !== null, data: (p.dataServers ?? []).length > 0, open: { source: p.source, entryId: p.entryId } });
  }
  for (const d of m.disabledPlugins ?? []) {
    cards.push({ key: `${d.installId}-off`, scope: d.scope, title: d.title, description: d.description, version: d.version, status: d.disabledBy === 'member' ? 'disabledMember' : 'disabledSpace', open: { source: d.source, entryId: d.entryId } });
  }
  for (const o of m.overridden) {
    cards.push({ key: `${o.installId}-over`, scope: o.scope, title: o.title ?? o.packageName, description: o.description ?? '', version: o.version ?? '', status: o.reason === 'incompatible' ? 'incompatible' : (o.reason ?? 'narrower-scope'), ...(o.entryId !== undefined && o.source !== undefined ? { open: { source: o.source, entryId: o.entryId } } : {}) });
  }
  return cards;
}

const STATUS_COLOR: Record<string, string> = { active: 'green', 'pending-restart': 'gold', incompatible: 'default', withdrawn: 'red', disabledMember: 'default', disabledSpace: 'default' };
const statusText = (s: string) => T.status[s] ?? T.overridden[s] ?? s;

/** Spec 051 revision (item 4): load status from the space's latest running personal session instance (display only). */
export function usePluginLoadStatus(sessionId: string | undefined) {
  return useQuery({ queryKey: ['plugin-load-status', sessionId], queryFn: () => pluginApps.status(sessionId!), enabled: sessionId !== undefined, refetchInterval: 20_000, retry: false, meta: { quiet: true } });
}

export function LoadStatusTag({ status }: { status: PluginLoadStatus | undefined }) {
  if (status === undefined) return null;
  if (status.phase === 'failed') {
    return (
      <Tooltip title={status.diagnostic ?? T.loadFailedNoDiagnostic}>
        <Tag color="red" data-testid="plugin-load-status">{T.loadFailed}</Tag>
      </Tooltip>
    );
  }
  if (status.phase === 'active') return <Tag color="green" data-testid="plugin-load-status">{T.loadActive}</Tag>;
  if (!status.enabled) return <Tag data-testid="plugin-load-status">{T.loadDisabled}</Tag>;
  return <Tag color="gold" data-testid="plugin-load-status">{T.loadPending}</Tag>;
}

function InstalledList({ spaceId, onOpen, statusSessionId }: { spaceId: string; onOpen(source: string, entryId: string): void; statusSessionId?: string }) {
  const mine = useMyPlugins(spaceId);
  const load = usePluginLoadStatus(statusSessionId);
  const loadOf = (pkg: string | undefined) => (pkg === undefined ? undefined : load.data?.plugins.find((x) => x.packageName === pkg));
  if (mine.isError) return <Alert type="error" showIcon title={String((mine.error as Error).message)} />;
  if (mine.data === undefined) return null;
  const cards = installedCards(mine.data);
  if (cards.length === 0) return <Empty description={T.emptyInstalled} />;
  return (
    <div data-testid="installed-list">
      {(['member', 'space', 'tenant'] as const).map((scope) => {
        const group = cards.filter((c) => c.scope === scope);
        if (group.length === 0) return null;
        return (
          <div key={scope} data-testid={`installed-group-${scope}`}>
            <div className="gl-serif" style={{ margin: '12px 0 6px' }}>
              {T.scope[scope]}
            </div>
            <Space wrap align="start">
              {group.map((c) => (
                <Card key={c.key} size="small" style={{ width: 280, cursor: c.open ? 'pointer' : 'default' }} data-testid="plugin-card" onClick={() => c.open && onOpen(c.open.source, c.open.entryId)}>
                  <div className="gl-serif">{c.title}</div>
                  <div className="gl-meta" style={{ minHeight: 20 }}>
                    {c.description}
                  </div>
                  {loadOf(c.packageName)?.phase === 'failed' ? (
                    <div className="gl-meta" style={{ color: 'var(--gl-danger, #c0392b)', wordBreak: 'break-word' }} data-testid="plugin-load-diagnostic">
                      {T.loadFailed}：{(loadOf(c.packageName)?.diagnostic ?? T.loadFailedNoDiagnostic).slice(0, 200)}
                    </div>
                  ) : null}
                  <Space size={4} wrap>
                    <Tag>{c.version}</Tag>
                    <Tag>{T.scope[c.scope]}</Tag>
                    <Tag color={STATUS_COLOR[c.status] ?? 'default'} data-testid="plugin-status">
                      {statusText(c.status)}
                    </Tag>
                    <LoadStatusTag status={loadOf(c.packageName)} />
                    {c.newVersion ? <Tag color="blue">{T.newVersion}</Tag> : null}
                    {c.data ? <Tag color="cyan" data-testid="data-plugin-tag">{T.dataPlugin}</Tag> : null}
                  </Space>
                </Card>
              ))}
            </Space>
          </div>
        );
      })}
    </div>
  );
}

const STATE_TYPE: Record<string, 'primary' | 'default'> = { install: 'primary', update: 'primary', installed: 'default', incompatible: 'default' };

/** Spec 042 2026-11-23 (P1-3): a data plugin is badged; members see "由管理员安装" instead of an install button. */
export function DataBadge() {
  return (
    <Tooltip title={T.dataPluginHint}>
      <Tag color="cyan" data-testid="data-plugin-tag">
        {T.dataPlugin}
      </Tag>
    </Tooltip>
  );
}

function DiscoverList({ spaceId, onOpen, canInstallData }: { spaceId: string; onOpen(source: string, entryId: string): void; canInstallData: boolean }) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [source, setSource] = useState('');
  const [sort, setSort] = useState('updated');
  // Search with a 250 ms debounce (DSH's discover page does the same).
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 250);
    return () => clearTimeout(t);
  }, [text]);
  const pages = useInfiniteQuery({
    queryKey: ['market-entries', spaceId, q, source, sort],
    queryFn: ({ pageParam }) => market.entries({ spaceId, q, source, sort, ...(pageParam === undefined ? {} : { cursor: pageParam }) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const entries: EntrySummary[] = pages.data?.pages.flatMap((p) => p.entries) ?? [];
  return (
    <div data-testid="discover-list">
      <Space wrap style={{ marginBottom: 12 }}>
        <Input.Search allowClear placeholder={T.search} value={text} onChange={(e) => setText(e.target.value)} style={{ width: 260 }} aria-label={T.search} />
        <Select value={source} onChange={setSource} style={{ width: 120 }} options={[{ value: '', label: T.sourceAll }, { value: 'platform', label: T.sourcePlatform }, { value: 'tenant', label: T.sourceTenant }]} aria-label="来源" />
        <Select value={sort} onChange={setSort} style={{ width: 120 }} options={[{ value: 'updated', label: T.sortUpdated }, { value: 'title', label: T.sortTitle }]} aria-label="排序" />
      </Space>
      {pages.isError ? <Alert type="error" showIcon title={String((pages.error as Error).message)} /> : null}
      {/* Spec 042 2026-11-23 (P1-10): an empty catalog says why and what the administrator can do. */}
      {pages.isSuccess && entries.length === 0 ? (
        q === '' && source === '' ? (
          <Empty data-testid="discover-empty" description={<><div style={{ fontWeight: 600 }}>{T.discoverEmpty}</div><div className="gl-meta" style={{ maxWidth: 460, margin: '6px auto 0' }}>{T.discoverEmptyHint}</div></>} />
        ) : (
          <Empty data-testid="discover-empty" description={T.discoverNoMatch} />
        )
      ) : null}
      <Space wrap align="start">
        {entries.map((e) => {
          const state = e.installState ?? 'install';
          const data = e.kind === 'data';
          const adminOnly = data && !canInstallData && state === 'install';
          return (
            <Card key={`${e.source}:${e.entryId}`} size="small" style={{ width: 280, cursor: 'pointer' }} data-testid="market-card" onClick={() => onOpen(e.source, e.entryId)}>
              <Space align="start">
                <div className="gl-badge" aria-hidden>
                  {[...e.title][0] ?? '·'}
                </div>
                <div>
                  <div className="gl-serif">
                    {e.title} {data ? <DataBadge /> : null}
                  </div>
                  <div className="gl-meta">{e.description}</div>
                  <div className="gl-meta">
                    {e.authorLabel ?? (e.source === 'platform' ? T.sourcePlatform : T.sourceTenant)} · {e.latestVersion ?? ''}
                  </div>
                </div>
              </Space>
              <div style={{ marginTop: 8 }}>
                {adminOnly ? (
                  <span className="gl-meta" data-testid="market-state">
                    {T.byAdmin}
                  </span>
                ) : (
                  <Button size="small" type={STATE_TYPE[state]} disabled={state === 'incompatible' || state === 'installed'} data-testid="market-state" onClick={(ev) => (ev.stopPropagation(), onOpen(e.source, e.entryId))}>
                    {T.state[state]}
                  </Button>
                )}
              </div>
            </Card>
          );
        })}
      </Space>
      {pages.hasNextPage ? (
        <div style={{ marginTop: 12 }}>
          <Button onClick={() => void pages.fetchNextPage()}>{T.more}</Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Spec 043 AC1: "让 Agent 创建插件" creates an authoring session in this space. A refusal (local tools off, no
 * non-production personal host, kernel without authoring) disables the entry and shows the server's reason.
 */
export function useAuthoringEntry(spaceId: string, onAuthoring?: (sessionId: string) => void) {
  const [unavailable, setUnavailable] = useState<{ spaceId: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const reason = unavailable?.spaceId === spaceId ? unavailable.message : undefined;
  const start = async () => {
    if (onAuthoring === undefined || busy || reason !== undefined) return;
    setBusy(true);
    try {
      const s = await authoring.createSession(spaceId);
      onAuthoring(s.sessionId);
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : String(e);
      if (e instanceof ApiError && (e.code === 'authoring-needs-local-tools' || e.code === 'authoring-unavailable' || e.status === 403)) setUnavailable({ spaceId, message: msg });
      else void message.error(msg);
    } finally {
      setBusy(false);
    }
  };
  return { reason, busy, start, enabled: onAuthoring !== undefined && reason === undefined };
}

export function PluginsPage({ spaceId, tab, onTab, onOpen, onAuthoring, reviewerId, canInstallData = false, statusSessionId }: { spaceId: string; tab: 'installed' | 'discover'; onTab(t: 'installed' | 'discover'): void; onOpen(source: string, entryId: string): void; onAuthoring?: (sessionId: string) => void; reviewerId?: string; canInstallData?: boolean; statusSessionId?: string }) {
  const qc = useQueryClient();
  const entry = useAuthoringEntry(spaceId, onAuthoring);
  const mine = useMyPlugins(spaceId);
  const instances = useMyInstances(spaceId);
  const pending = (mine.data?.plugins ?? []).some((p) => p.status === 'pending-restart') || mine.data?.pendingRebuild === true || (instances.data ?? []).some((i) => i.pendingComposition === true);
  return (
    <div style={{ padding: '8px 24px 24px' }} data-testid="plugins-page">
      <Space style={{ width: '100%', justifyContent: 'space-between' }}>
        <span className="gl-serif" style={{ fontSize: 18 }}>
          {T.title}
        </span>
        <Space>
          <Button
            onClick={() => {
              void qc.invalidateQueries({ queryKey: ['my-plugins'] });
              void qc.invalidateQueries({ queryKey: ['market-entries'] });
              void qc.invalidateQueries({ queryKey: ['my-instances'] });
            }}
          >
            {T.refresh}
          </Button>
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'market', label: T.fromMarket, onClick: () => onTab('discover') },
                // Spec 043 AC1: authoring sessions (disabled with the server's reason after a refusal).
                { key: 'agent', label: <Tooltip title={entry.reason ?? (onAuthoring === undefined ? T.byAgentHint : undefined)}><span data-testid="add-by-agent">{T.byAgent}</span></Tooltip>, disabled: !entry.enabled, onClick: () => void entry.start() },
              ],
            }}
          >
            <Button type="primary" data-testid="add-plugin">
              {T.add} ▾
            </Button>
          </Dropdown>
        </Space>
      </Space>
      {entry.reason !== undefined ? <Alert style={{ marginTop: 12 }} type="info" showIcon data-testid="authoring-unavailable" title={entry.reason} /> : null}
      {reviewerId !== undefined ? <ReviewQueue spaceId={spaceId} memberId={reviewerId} /> : null}
      {pending ? (
        <Alert style={{ marginTop: 12 }} type="warning" showIcon data-testid="restart-banner" title={T.restartBanner} action={<RestartControl spaceId={spaceId} compact />} />
      ) : null}
      <Tabs
        activeKey={tab}
        onChange={(k) => onTab(k as 'installed' | 'discover')}
        items={[
          { key: 'installed', label: T.installed, children: <InstalledList spaceId={spaceId} onOpen={onOpen} {...(statusSessionId === undefined ? {} : { statusSessionId })} /> },
          { key: 'discover', label: T.discover, children: <DiscoverList spaceId={spaceId} onOpen={onOpen} canInstallData={canInstallData} /> },
        ]}
      />
    </div>
  );
}
