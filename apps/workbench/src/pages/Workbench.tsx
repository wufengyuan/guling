import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Dropdown, Empty, Layout, Select, Space, Tabs, Tag, Tooltip, message } from 'antd';
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { market, type SessionSkill } from '../api/market.ts';
import { ApprovalCard } from '../components/ApprovalList.tsx';
import { ReportedTag } from '../components/Timeline.tsx';
import { formatRoute, parseRoute, type Route } from '../nav/route.ts';
import { PluginDetail } from '../plugins/PluginDetail.tsx';
import { PluginsPage, useAuthoringEntry, useMyPlugins } from '../plugins/PluginsPage.tsx';
import { AuthoringLabel } from '../authoring/AuthoringLabel.tsx';
import { DraftsPanel } from '../authoring/DraftsPanel.tsx';
import { TrialCard } from '../authoring/TrialCard.tsx';
import { FilesPanel } from '../right/FilesPanel.tsx';
import { SkillPanel } from '../right/SkillPanel.tsx';
import { SettingsPage } from '../settings/SettingsPage.tsx';
import { consoleAccess } from '../api/admin.ts';
import { ApiError, api, type Me, type Session } from '../api/client.ts';
import { ApprovalList } from '../components/ApprovalList.tsx';
import { useBreakGlass } from '../components/BreakGlass.tsx';
import { SpaceGrantDialog } from '../components/SpaceGrantDialog.tsx';
import { formatUntil, useNow } from '../components/time.ts';
import { ConnectionBadge } from '../components/ConnectionBadge.tsx';
import { Conversation } from '../components/Conversation.tsx';
import { EvidencePanel } from '../components/EvidencePanel.tsx';
import { dataGateway } from '../api/data-gateway.ts';
import { gatewayEvidence } from '../evidence/source.ts';
import { NewSessionDialog } from '../components/NewSessionDialog.tsx';
import { SessionList } from '../components/SessionList.tsx';
import { FactoryPage } from '../factory/FactoryPage.tsx';
import { PluginsTab } from '../factory/PluginsTab.tsx';
import { useTodoEvents } from '../events/todoStream.ts';
import { TERMINAL_EVENTS, type SessionEvent, type TodoKind } from '../events/types.ts';
import { useSessionEvents } from '../events/useSessionEvents.ts';
import { zh } from '../i18n/zh.ts';
import { reduceEvents } from '../timeline/model.ts';
import { RevealProvider } from '../reveal/context.tsx';

/** Spec 044 AC15: the session page's data evidence comes only from the data gateway's audit (evidence endpoint). */
const DATA_EVIDENCE = gatewayEvidence((sessionId, toolCallId) => dataGateway.evidence(sessionId, toolCallId));

/** Stands in while no session is selected: hooks run unconditionally, nothing is rendered for it. */
const PLACEHOLDER_SESSION = { id: '', spaceId: '', purpose: 'clinical', status: 'closed', title: null, createdAt: '', expiresAt: '', breakGlass: null, breakGlassUsed: false, presetTitle: null, presetRevision: null, trial: false } as const satisfies Session;

// Spec 007: the console is a separate bundle; ordinary members never download it.
const ConsoleApp = lazy(() => import('../console/ConsoleApp.tsx'));

export function Workbench({ me: initialMe, onLogout }: { me: Me; onLogout(): void }) {
  const qc = useQueryClient();
  // Spec 017: spaces change while signed in (a grant approved, expired or revoked; a cap changed) — refetched on signals.
  const meQuery = useQuery({ queryKey: ['me'], queryFn: () => api.me(), initialData: initialMe, staleTime: 60_000 });
  const me = meQuery.data;
  // Spec 042 AC1: hash routes; a reload stays on the same view.
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  const view = route.view === 'console' ? 'console' : route.view === 'factory' ? 'factory' : 'workbench';
  const access = consoleAccess(me);
  const canManage = access.any;
  const go = useCallback((r: Route) => {
    setRoute(r);
    history.replaceState(null, '', formatRoute(r));
  }, []);
  const switchView = (v: 'workbench' | 'console' | 'factory', page?: string) => go(v === 'console' ? { view: 'console', ...(page ? { page } : {}) } : v === 'factory' ? { view: 'factory' } : { view: 'chat' });
  useEffect(() => {
    const onHash = () => setRoute(parseRoute(location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const [spaceId, setSpaceId] = useState<string | undefined>(me.currentSpaceId ?? me.spaces[0]?.id);
  const [sessionId, setSessionId] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [selectedTool, setSelectedTool] = useState<string>();
  const [tab, setTab] = useState('todos');
  const [skill, setSkill] = useState<SessionSkill>();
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
  // Spec 043: an authoring session runs on the member's own (authoring) instance: the personal features apply to it too.
  const authoringSession = session?.kind === 'authoring';
  const personal = session?.instanceClass === 'personal' || authoringSession;
  const openAuthoring = useCallback(
    (id: string) => {
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      go({ view: 'chat' });
      setSessionId(id);
      setSelectedTool(undefined);
      setTab('drafts');
    },
    [qc, go],
  );
  const authoringEntry = useAuthoringEntry(spaceId ?? '', openAuthoring);
  const reviewerId = me.member.tenantRoles.includes('tenant_admin') ? me.member.id : undefined;
  // Spec 042: plugin titles for tool cards, the session's skills for `/name` links, the instance for "导出工作区".
  const mine = useMyPlugins(spaceId ?? '', personal);
  const titles = useMemo(() => new Map((mine.data?.plugins ?? []).map((p) => [p.packageName, p.title ?? p.packageName])), [mine.data]);
  const sessionSkills = useQuery({ queryKey: ['skills', sessionId], queryFn: () => market.skills(sessionId!), enabled: personal && sessionId !== undefined, staleTime: 30_000 });
  const instances = useQuery({ queryKey: ['my-instances'], queryFn: market.myInstances, enabled: personal });
  const instanceId = instances.data?.find((i) => (authoringSession ? i.instanceClass === 'authoring' && i.spaceId === session?.spaceId : i.instanceClass === 'personal' && i.spaceId === session?.spaceId && i.purpose === session?.purpose))?.id;
  const openSkill = useCallback(
    (name: string) => {
      const found = (sessionSkills.data?.skills ?? []).find((x) => x.name === name);
      setSkill(found ?? { name, description: '', source: 'workspace' });
      setTab('skill');
    },
    [sessionSkills.data],
  );
  const renderPermission = (step: { approvalId?: string; toolName?: string; summary?: string; title: string }) => {
    const a = (approvals.data ?? []).find((x) => x.id === step.approvalId);
    const outcome = step.approvalId === undefined ? undefined : timeline.approvalOutcomes.get(step.approvalId);
    if (a !== undefined && a.status === 'pending') return <ApprovalCard a={a} now={now} onDone={() => void approvals.refetch()} {...(session?.purpose === undefined ? {} : { purpose: session.purpose })} />;
    return (
      <div className="gl-step" data-testid="permission-result">
        <Tag color="purple">{zh.kernelPermission.tool(step.toolName ?? step.title)}</Tag>
        <ReportedTag />
        <span className="gl-meta">{outcome === 'allow-once' || outcome === 'approved' ? zh.kernelPermission.allowOnce : outcome === 'expired' ? zh.approvalState.expired : outcome !== undefined ? zh.approvalState.rejected : zh.approvalState.pending}</span>
      </div>
    );
  };
  const todoPanel = (
    <Layout.Sider width={360} style={{ padding: '0 12px', overflow: 'auto', borderLeft: '1px solid var(--rule)' }}>
      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          // Spec 043 AC13: the drafts panel, only in an authoring session.
          ...(authoringSession && sessionId !== undefined && spaceId !== undefined ? [{ key: 'drafts', label: <span data-testid="tab-drafts">{zh.authoring.panel}</span>, children: <DraftsPanel sessionId={sessionId} spaceId={session!.spaceId} updates={timeline.drafts} {...(timeline.authoringClosed === undefined ? {} : { closedReason: timeline.authoringClosed })} /> }] : []),
          { key: 'skill', label: zh.wb.right.skill, children: <SkillPanel sessionId={personal ? sessionId : undefined} skill={skill} /> },
          { key: 'evidence', label: zh.evidence, children: <EvidencePanel tool={tool} personal={personal} source={DATA_EVIDENCE} {...(sessionId === undefined ? {} : { sessionId })} /> },
          {
            key: 'files',
            label: zh.wb.right.files,
            children: (
              <FilesPanel
                files={timeline.files}
                instanceId={instanceId}
                onLocate={(id) => {
                  setSelectedTool(id);
                  setTab('evidence');
                }}
              />
            ),
          },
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
        // Spec 023 AC10 / AC17: one reveal store per session view (keyed: leaving the session drops every shown value; the
        // right-hand panel's tabs share it, so switching tabs does not).
        <RevealProvider key={sessionId ?? 'none'} sessionId={sessionId ?? ''} purpose={session?.purpose ?? ''} {...(session?.kind === undefined ? {} : { kind: session.kind })}>
        <Layout>
          <Layout.Sider width={260} style={{ padding: 12, overflow: 'auto', borderRight: '1px solid var(--rule)' }} data-testid="left-nav">
            <Space direction="vertical" style={{ width: '100%', marginBottom: 8 }}>
              <Button type="primary" block onClick={() => (go({ view: 'chat' }), setCreating(true))}>
                {zh.newSession}
              </Button>
              <Button block type={route.view === 'plugins' || route.view === 'plugin' ? 'default' : 'text'} onClick={() => go({ view: 'plugins', tab: 'installed' })} data-testid="nav-plugins">
                {zh.wb.nav.plugins}
              </Button>
              <Button block type={route.view === 'settings' ? 'default' : 'text'} onClick={() => go({ view: 'settings' })} data-testid="nav-settings">
                {zh.wb.nav.settings}
              </Button>
            </Space>
            <span className="gl-serif" style={{ color: 'var(--ink)' }}>
              {zh.sessions}
            </span>
            <SessionList
              sessions={sessions.data ?? []}
              spaceId={spaceId}
              selectedId={sessionId}
              onSelect={(id) => {
                go({ view: 'chat' });
                setSessionId(id);
                setSelectedTool(undefined);
              }}
              onClose={(id) => void closeSession(id)}
            />
          </Layout.Sider>
          <Layout.Content style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
            {route.view === 'plugins' ? (
              <PluginsPage spaceId={spaceId} tab={route.tab} onTab={(t) => go({ view: 'plugins', tab: t })} onOpen={(source, entryId) => go({ view: 'plugin', source: source as 'platform' | 'tenant', entryId })} onAuthoring={openAuthoring} {...(reviewerId === undefined ? {} : { reviewerId })} />
            ) : route.view === 'plugin' ? (
              <PluginDetail source={route.source} entryId={route.entryId} spaceId={spaceId} onBack={() => go({ view: 'plugins', tab: 'installed' })} />
            ) : route.view === 'settings' ? (
              <SettingsPage spaceId={spaceId} />
            ) : session ? (
              <>
                <div style={{ padding: '8px 16px', borderBottom: '1px solid var(--rule)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="gl-serif">{session.title ?? zh.untitled}</span>
                  {authoringSession ? <AuthoringLabel /> : null}
                  {/* Spec 036 AC11: the agent (preset) and version; a trial session is marked as such. */}
                  {session.presetTitle ? (
                    <Tag color={session.trial ? 'orange' : 'geekblue'} data-testid="session-header-preset">
                      {session.trial ? zh.preset.trialHeader(session.presetTitle) : zh.preset.revisionLabel(session.presetTitle, session.presetRevision)}
                    </Tag>
                  ) : null}
                  <Tag data-testid="session-header-purpose">
                    {zh.purposeLabel}：{zh.purpose[session.purpose]}
                  </Tag>
                  {/* Spec 042 AC12: a domain-only session is marked for as long as it is open (persisted mark or its event; M3). */}
                  {session.domainOnly === true || timeline.notices.some((n) => n.type === 'session.domain-only') ? (
                    <Tooltip title={zh.wb.domainOnlyHint}>
                      <Tag color="geekblue" data-testid="domain-only">
                        {zh.wb.domainOnly}
                      </Tag>
                    </Tooltip>
                  ) : null}
                  <span style={{ flex: 1 }} />
                  {/* Spec 043 AC1: the session header's "更多" menu carries the same authoring entry. */}
                  <Dropdown trigger={['click']} menu={{ items: [{ key: 'agent', label: <span data-testid="more-by-agent">{zh.authoring.entry}</span>, disabled: !authoringEntry.enabled, onClick: () => void authoringEntry.start() }] }}>
                    <Button size="small" data-testid="session-more">
                      {zh.authoring.more} ▾
                    </Button>
                  </Dropdown>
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
                    titles={titles}
                    renderPermission={renderPermission}
                    {...(authoringSession && sessionId !== undefined ? { renderTrial: (step: { requestId: string; path: string; expiresAt: string }) => <TrialCard sessionId={sessionId} step={step} onStarted={() => setTab('drafts')} /> } : {})}
                    {...(personal ? { onOpenSkill: openSkill } : {})}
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
        </RevealProvider>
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
