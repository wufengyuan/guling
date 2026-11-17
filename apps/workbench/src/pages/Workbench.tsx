import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Empty, Layout, Select, Space, Tabs, Tag, message } from 'antd';
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { consoleAccess } from '../api/admin.ts';
import { ApiError, api, type Me, type Session } from '../api/client.ts';
import { ApprovalList } from '../components/ApprovalList.tsx';
import { useBreakGlass } from '../components/BreakGlass.tsx';
import { SpaceGrantDialog } from '../components/SpaceGrantDialog.tsx';
import { formatUntil, useNow } from '../components/time.ts';
import { ConnectionBadge } from '../components/ConnectionBadge.tsx';
import { Conversation } from '../components/Conversation.tsx';
import { EvidencePanel } from '../components/EvidencePanel.tsx';
import { NewSessionDialog } from '../components/NewSessionDialog.tsx';
import { SessionList } from '../components/SessionList.tsx';
import { FactoryPage } from '../factory/FactoryPage.tsx';
import { PluginsTab } from '../factory/PluginsTab.tsx';
import { useTodoEvents } from '../events/todoStream.ts';
import { TERMINAL_EVENTS, type SessionEvent, type TodoKind } from '../events/types.ts';
import { useSessionEvents } from '../events/useSessionEvents.ts';
import { zh } from '../i18n/zh.ts';
import { reduceEvents } from '../timeline/model.ts';

/** Stands in while no session is selected: hooks run unconditionally, nothing is rendered for it. */
const PLACEHOLDER_SESSION = { id: '', spaceId: '', purpose: 'clinical', status: 'closed', title: null, createdAt: '', expiresAt: '', breakGlass: null, breakGlassUsed: false, presetTitle: null, presetRevision: null, trial: false } as const satisfies Session;

// Spec 007: the console is a separate bundle; ordinary members never download it.
const ConsoleApp = lazy(() => import('../console/ConsoleApp.tsx'));

export function Workbench({ me: initialMe, onLogout }: { me: Me; onLogout(): void }) {
  const qc = useQueryClient();
  // Spec 017: spaces change while signed in (a grant approved, expired or revoked; a cap changed) — refetched on signals.
  const meQuery = useQuery({ queryKey: ['me'], queryFn: () => api.me(), initialData: initialMe, staleTime: 60_000 });
  const me = meQuery.data;
  const [view, setView] = useState<'workbench' | 'console' | 'factory'>(location.hash.startsWith('#/console') ? 'console' : location.hash.startsWith('#/factory') ? 'factory' : 'workbench');
  const access = consoleAccess(me);
  const canManage = access.any;
  const switchView = (v: 'workbench' | 'console' | 'factory', page?: string) => {
    setView(v);
    history.replaceState(null, '', v === 'console' ? `#/console${page ? `/${page}` : ''}` : v === 'factory' ? '#/factory' : '#/');
  };
  const [spaceId, setSpaceId] = useState<string | undefined>(me.currentSpaceId ?? me.spaces[0]?.id);
  const [sessionId, setSessionId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [selectedTool, setSelectedTool] = useState<string>();
  const [tab, setTab] = useState('todos');
  const now = useNow(30_000);

  const sessions = useQuery({ queryKey: ['sessions'], queryFn: api.sessions });
  // AC8: refresh every 30 s, on window focus, and on to-do events of the open session.
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: () => api.approvals('pending'), refetchInterval: 30_000, refetchOnWindowFocus: true });
  // Spec 017 AC17: grant requests (space owners) and break-glass reviews (auditors), same 30 s fallback polling.
  const ownedSpaceIds = useMemo(() => new Set(access.ownedSpaces.map((s) => s.id)), [access.ownedSpaces]);
  const isAuditor = me.member.tenantRoles.includes('auditor');
  const grantTodos = useQuery({ queryKey: ['space-grants', 'managed', 'pending'], queryFn: () => api.spaceGrants('managed', 'pending'), enabled: ownedSpaceIds.size > 0, refetchInterval: 30_000, refetchOnWindowFocus: true });
  const reviewTodos = useQuery({ queryKey: ['break-glass', 'pending'], queryFn: () => api.breakGlassList('pending'), enabled: isAuditor, refetchInterval: 30_000, refetchOnWindowFocus: true });
  const grants = (grantTodos.data ?? []).filter((g) => g.status === 'pending' && ownedSpaceIds.has(g.spaceId));
  const reviews = (reviewTodos.data ?? []).filter((r) => r.overdue);
  const refreshGrants = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['space-grants'] });
    void qc.invalidateQueries({ queryKey: ['me'] });
  }, [qc]);
  const onTodo = useCallback(
    (kind: TodoKind) => {
      if (kind === 'space-grant') refreshGrants();
      else void qc.invalidateQueries({ queryKey: ['break-glass'] });
    },
    [qc, refreshGrants],
  );
  useTodoEvents(onTodo);
  const onEvent = useCallback(
    (e: SessionEvent) => {
      if (e.type === 'approval.requested' || e.type === 'approval.resolved' || TERMINAL_EVENTS.has(e.type)) void qc.invalidateQueries({ queryKey: ['approvals'] });
      if (e.type === 'user.message' || e.type === 'break-glass.started' || e.type === 'break-glass.ended' || TERMINAL_EVENTS.has(e.type)) void qc.invalidateQueries({ queryKey: ['sessions'] });
    },
    [qc],
  );
  const stream = useSessionEvents(sessionId, onEvent);
  // AC10: a stream closed because the login ended leaves the workbench like any other 401.
  useEffect(() => {
    if (stream.ended === 'unauthenticated') onLogout();
    // Access to the space ended: refresh lists so its content disappears (the server already filters it).
    if (stream.ended === 'forbidden') {
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      void qc.invalidateQueries({ queryKey: ['approvals'] });
    }
  }, [stream.ended, onLogout, qc]);
  const session = sessions.data?.find((s) => s.id === sessionId);
  const timeline = useMemo(() => reduceEvents(stream.events), [stream.events]);
  const tool = selectedTool === undefined ? undefined : timeline.turns.find((t) => t.tools.has(selectedTool))?.tools.get(selectedTool);
  const currentSpace = me.spaces.find((s) => s.id === spaceId);
  const breakGlass = useBreakGlass({
    session: session ?? PLACEHOLDER_SESSION,
    space: me.spaces.find((s) => s.id === session?.spaceId),
    // The latest event wins; before any event arrives, the session record.
    current: timeline.breakGlass !== undefined ? timeline.breakGlass : (session?.breakGlass ?? null),
    used: (session?.breakGlassUsed ?? false) || timeline.marks.length > 0,
    epoch: timeline.marks.length,
    onChanged: () => void qc.invalidateQueries({ queryKey: ['sessions'] }),
    onNewSession: () => setCreating(true),
  });
  const todoCount = (approvals.data?.length ?? 0) + grants.length + reviews.length;
  const todoPanel = (
    <Layout.Sider width={340} style={{ padding: '0 12px', overflow: 'auto', borderLeft: '1px solid var(--rule)' }}>
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          { key: 'evidence', label: zh.evidence, children: <EvidencePanel tool={tool} /> },
          {
            key: 'todos',
            label: (
              <Badge count={todoCount} size="small" offset={[8, 0]} color="var(--cinnabar)">
                {zh.todos}
              </Badge>
            ),
            children: (
              <ApprovalList
                approvals={approvals.data ?? []}
                sessions={sessions.data ?? []}
                onChanged={() => void approvals.refetch()}
                grants={grants}
                onGrantsChanged={refreshGrants}
                reviews={reviews}
                onOpenReview={() => switchView('console', 'break-glass')}
              />
            ),
          },
        ]}
      />
    </Layout.Sider>
  );

  const switchSpace = async (id: string) => {
    try {
      await api.setSpace(id);
      setSpaceId(id);
      setSessionId(undefined);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  const logout = async () => {
    try {
      await api.logout();
      onLogout();
    } catch (e) {
      // Fail closed: do not pretend the session ended while its cookie may still be valid.
      if (e instanceof ApiError && e.status === 401) onLogout();
      else void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  const closeSession = async (id: string) => {
    try {
      await api.closeSession(id);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      void qc.invalidateQueries({ queryKey: ['sessions'] });
    }
  };

  return (
    <Layout style={{ height: '100%' }}>
      <Layout.Header style={{ display: 'flex', alignItems: 'center', gap: 24, paddingInline: 20 }}>
        <span className="gl-brand">
          {zh.product}
          <small>{zh.productSub}</small>
        </span>
        <span style={{ flex: 1 }} />
        {me.spaces.length > 0 ? (
          <Select
            data-testid="space-select"
            value={spaceId}
            style={{ minWidth: 180 }}
            options={me.spaces.map((s) => ({ value: s.id, label: s.grantExpiresAt ? `${s.name}（${zh.grant.temporary(formatUntil(s.grantExpiresAt, now))}）` : s.name }))}
            onChange={(v) => void switchSpace(v)}
            aria-label={zh.space}
          />
        ) : null}
        {currentSpace?.grantExpiresAt ? (
          <Tag color="gold" data-testid="grant-expiry">
            {zh.grant.temporary(formatUntil(currentSpace.grantExpiresAt, now))}
          </Tag>
        ) : null}
        <Button size="small" onClick={() => setRequesting(true)}>
          {zh.grant.request}
        </Button>
        {/* Spec 036: the Agent factory, for developers and owners of the current space (regular membership). */}
        {currentSpace && currentSpace.grantExpiresAt === null && currentSpace.roles.some((r) => r === 'developer' || r === 'space_owner') ? (
          <Button size="small" onClick={() => switchView(view === 'factory' ? 'workbench' : 'factory')}>
            {view === 'factory' ? '返回工作台' : 'Agent 工厂'}
          </Button>
        ) : null}
        {canManage ? (
          <Button size="small" onClick={() => switchView(view === 'console' ? 'workbench' : 'console')}>
            {view === 'console' ? '返回工作台' : '管理'}
          </Button>
        ) : null}
        <span style={{ color: '#d9e3df' }}>{me.member.displayName}</span>
        <Button size="small" onClick={() => void logout()}>
          {zh.logout}
        </Button>
      </Layout.Header>
      {view === 'console' && canManage ? (
        <Layout.Content style={{ minHeight: 0 }}>
          <Suspense fallback={null}>
            <ConsoleApp me={me} />
          </Suspense>
        </Layout.Content>
      ) : view === 'factory' && spaceId !== undefined && currentSpace !== undefined ? (
        <Layout.Content style={{ minHeight: 0 }}>
          {/* Spec 038: connector plugins next to presets in the Agent factory. */}
          <Tabs
            style={{ padding: '0 16px' }}
            items={[
              {
                key: 'presets',
                label: 'Agent',
                children: (
                  <FactoryPage
                    spaceId={spaceId}
                    defaultPurpose={currentSpace.defaultPurpose}
                    onTrial={(s) => {
                      void qc.invalidateQueries({ queryKey: ['sessions'] });
                      switchView('workbench');
                      setSessionId(s.id);
                    }}
                  />
                ),
              },
              {
                key: 'plugins',
                label: <span data-testid="factory-plugins-tab">插件</span>,
                children: (
                  <PluginsTab
                    spaceId={spaceId}
                    defaultPurpose={currentSpace.defaultPurpose}
                    onTrial={(s) => {
                      void qc.invalidateQueries({ queryKey: ['sessions'] });
                      switchView('workbench');
                      setSessionId(s.id);
                    }}
                  />
                ),
              },
            ]}
          />
        </Layout.Content>
      ) : me.spaces.length === 0 || spaceId === undefined || currentSpace === undefined ? (
        // Auditors and owners may have no space of their own: the to-do centre stays reachable.
        <Layout>
          <Layout.Content style={{ display: 'grid', placeItems: 'center' }}>
            <Empty description={zh.noSpace} />
          </Layout.Content>
          {todoPanel}
        </Layout>
      ) : (
        <Layout>
          <Layout.Sider width={280} style={{ padding: 12, overflow: 'auto', borderRight: '1px solid var(--rule)' }}>
            <Space style={{ width: '100%', justifyContent: 'space-between', marginBottom: 8 }}>
              <span className="gl-serif" style={{ color: 'var(--ink)' }}>
                {zh.sessions}
              </span>
              <Button type="primary" size="small" onClick={() => setCreating(true)}>
                {zh.newSession}
              </Button>
            </Space>
            <SessionList
              sessions={sessions.data ?? []}
              spaceId={spaceId}
              selectedId={sessionId}
              onSelect={(id) => {
                setSessionId(id);
                setSelectedTool(undefined);
              }}
              onClose={(id) => void closeSession(id)}
            />
          </Layout.Sider>
          <Layout.Content style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            {session ? (
              <>
                <div style={{ padding: '8px 16px', borderBottom: '1px solid var(--rule)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="gl-serif">{session.title ?? zh.untitled}</span>
                  {/* Spec 036 AC11: the agent (preset) and version; a trial session is marked as such. */}
                  {session.presetTitle ? (
                    <Tag color={session.trial ? 'orange' : 'geekblue'} data-testid="session-header-preset">
                      {session.trial ? zh.preset.trialHeader(session.presetTitle) : zh.preset.revisionLabel(session.presetTitle, session.presetRevision)}
                    </Tag>
                  ) : null}
                  <Tag data-testid="session-header-purpose">
                    {zh.purposeLabel}：{zh.purpose[session.purpose]}
                  </Tag>
                  <span style={{ flex: 1 }} />
                  {breakGlass.actions}
                  <ConnectionBadge status={stream.status} ended={stream.ended} onReconnect={stream.reconnect} />
                </div>
                {breakGlass.banner}
                <div style={{ flex: 1, minHeight: 0 }}>
                  <Conversation
                    session={session}
                    events={stream.events}
                    selectedTool={selectedTool}
                    onSelectTool={(id) => {
                      setSelectedTool(id);
                      setTab('evidence');
                    }}
                  />
                </div>
              </>
            ) : (
              <div style={{ display: 'grid', placeItems: 'center', flex: 1 }}>
                <Empty description={zh.pickSession} />
              </div>
            )}
          </Layout.Content>
          {todoPanel}
        </Layout>
      )}
      {creating ? (
        <NewSessionDialog
          open
          spaceId={spaceId ?? ''}
          defaultPurpose={currentSpace?.defaultPurpose ?? 'clinical'}
          onCancel={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            void qc.invalidateQueries({ queryKey: ['sessions'] });
            setSessionId(s.id);
          }}
        />
      ) : null}
      <SpaceGrantDialog open={requesting} onClose={() => setRequesting(false)} onChanged={refreshGrants} />
    </Layout>
  );
}
