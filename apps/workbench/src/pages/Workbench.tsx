import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, ConfigProvider, Dropdown, Empty, Modal, Tabs, Tag, Tooltip, message } from 'antd';
import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { market, type MyPlugin, type SessionSkill } from '../api/market.ts';
import { ApprovalCard } from '../components/ApprovalList.tsx';
import { ReportedTag } from '../components/Timeline.tsx';
import { formatRoute, parseRoute, type Route } from '../nav/route.ts';
import { PluginDetail } from '../plugins/PluginDetail.tsx';
import { PluginsPage, useAuthoringEntry, useMyPlugins } from '../plugins/PluginsPage.tsx';
import { RestartControl } from '../plugins/common.tsx';
import { AuthoringLabel } from '../authoring/AuthoringLabel.tsx';
import { authoring as authoringApi, codeText } from '../api/authoring.ts';
import { DraftsPanel } from '../authoring/DraftsPanel.tsx';
import { TrialCard } from '../authoring/TrialCard.tsx';
import { FilesPanel } from '../right/FilesPanel.tsx';
import { SkillPanel } from '../right/SkillPanel.tsx';
import { SettingsPage } from '../settings/SettingsPage.tsx';
import { useSessionModel } from '../settings/useSessionModel.ts';
import { consoleAccess } from '../api/admin.ts';
import { ApiError, api, type Me, type Session } from '../api/client.ts';
import { ApprovalList } from '../components/ApprovalList.tsx';
import { useBreakGlass } from '../components/BreakGlass.tsx';
import { SpaceGrantDialog } from '../components/SpaceGrantDialog.tsx';
import { useNow } from '../components/time.ts';
import { ConnectionBadge } from '../components/ConnectionBadge.tsx';
import { Conversation } from '../components/Conversation.tsx';
import { EvidencePanel } from '../components/EvidencePanel.tsx';
import { IconMore, IconPanelRight, IconShield } from '../components/icons.tsx';
import { dataGateway } from '../api/data-gateway.ts';
import { gatewayEvidence } from '../evidence/source.ts';
import { NewSessionDialog } from '../components/NewSessionDialog.tsx';
import { FactoryPage } from '../factory/FactoryPage.tsx';
import { PluginsTab } from '../factory/PluginsTab.tsx';
import { useTodoEvents } from '../events/todoStream.ts';
import { TERMINAL_EVENTS, type SessionEvent, type TodoKind } from '../events/types.ts';
import { useSessionEvents } from '../events/useSessionEvents.ts';
import { zh } from '../i18n/zh.ts';
import { reduceEvents } from '../timeline/model.ts';
import { RevealProvider } from '../reveal/context.tsx';
import { Landing } from '../shell/Landing.tsx';
import { PluginTab, RightPanel, StartPage, type PanelTab, type PendingTile } from '../shell/RightPanel.tsx';
import { usePluginApps } from '../plugin-apps/usePluginApps.tsx';
import { appHostOf, canHostApps, decideOpen } from '../plugin-apps/open-plugin.ts';
import { Sidebar } from '../shell/Sidebar.tsx';
import { CommandPalette } from '../shell/CommandPalette.tsx';
import { useElderClass, useElderMode } from '../shell/elderMode.ts';
import { HospitalHistoryItem, HospitalNav } from '../shell/HospitalNav.tsx';
import { HospitalPageView } from '../shell/HospitalPages.tsx';
import { TopBar } from '../shell/TopBar.tsx';
import { MAIN_MIN, PANEL_DEFAULT, PANEL_MIN, Splitter, usePanelWidth } from '../shell/Splitter.tsx';
import { displayTitle } from '../text/sessionTitle.ts';
import { SpaceWorkspace } from '../space/SpaceWorkspace.tsx';

/** Spec 044 AC15: the session page's data evidence comes only from the data gateway's audit (evidence endpoint). */
const DATA_EVIDENCE = gatewayEvidence((sessionId, toolCallId) => dataGateway.evidence(sessionId, toolCallId));

/** Stands in while no session is selected: hooks run unconditionally, nothing is rendered for it. */
const PLACEHOLDER_SESSION = { id: '', spaceId: '', purpose: 'clinical', status: 'closed', title: null, createdAt: '', expiresAt: '', breakGlass: null, breakGlassUsed: false, presetTitle: null, presetRevision: null, trial: false } as const satisfies Session;

/** Spec 057 (H-03): 长者模式 — one step larger type for every antd component (styles.css `.gl-elder` does the rest). */
const ELDER_THEME = { token: { fontSize: 17, fontSizeSM: 15, fontSizeLG: 19, colorTextSecondary: '#3d4451', colorTextTertiary: '#4b5563' } };

// Spec 007: the console is a separate bundle; ordinary members never download it.
const ConsoleApp = lazy(() => import('../console/ConsoleApp.tsx'));

/**
 * The workbench shell, laid out after the DSH reference screenshots (spec 042 2026-11-23): a light sidebar (no top bar),
 * the main column (session header, 对话 / 轨迹, record and composer; or the plugins pages), the right panel (tabs with
 * "+" and the "开始" page) and settings as a modal.
 */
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
  const [spaceId, setSpaceId] = useState<string | undefined>(me.currentSpaceId ?? me.spaces[0]?.id);
  const [sessionId, setSessionId] = useState<string | undefined>(() => (route.view === 'chat' ? route.session : undefined));
  useEffect(() => {
    const onHash = () => {
      const r = parseRoute(location.hash);
      setRoute(r);
      // A shared link (#/s/<id>) opens the session (only the member's own sessions are listed; others are not found).
      if (r.view === 'chat' && r.session !== undefined) setSessionId(r.session);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const [creating, setCreating] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [selectedTool, setSelectedTool] = useState<string>();
  const [tab, setTab] = useState('todos');
  const [skill, setSkill] = useState<SessionSkill>();
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [rightOpen, setRightOpen] = useState(true);
  const [rightWide, setRightWide] = useState(false);
  // 2026-11-26 (DSH): the right panel's width, set with the splitter and kept per member.
  const [rightWidth, setRightWidth] = usePanelWidth(me.member.id);
  const [pluginTabs, setPluginTabs] = useState<MyPlugin[]>([]);
  const [startOpen, setStartOpen] = useState(false);
  const [convTab, setConvTab] = useState<'chat' | 'trace'>('chat');
  const now = useNow(30_000);
  // Spec 057 P0 part 2: the hospital shell (top bar + 「医院版导航」) when the tenant turned it on; DSH-style otherwise.
  const hospital = me.tenant?.workbenchNav === 'hospital';
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [elder] = useElderMode(me.member.id);
  useElderClass(elder);
  useEffect(() => {
    if (!hospital) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'KeyK') {
        e.preventDefault();
        setPaletteOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hospital]);

  // P1-11: refreshed every 30 s too, so sessions interrupted by a restart elsewhere do not keep showing "进行中".
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: api.sessions, refetchInterval: 30_000 });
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
  // The space's agent routes: the composer shows the model of the session's agent (or the default).
  const presets = useQuery({ queryKey: ['space-presets', session?.spaceId], queryFn: () => api.spacePresets(session!.spaceId), enabled: session !== undefined, retry: false, staleTime: 60_000 });
  const route0 = (presets.data ?? []).find((p) => (session?.presetTitle ? p.title === session.presetTitle : p.name === 'default'))?.routes.orchestrator;
  // Spec 054: the session's own model (e.g. the member's default), not just the space default.
  const activeModel = useSessionModel(session, route0);
  const timeline = useMemo(() => reduceEvents(stream.events), [stream.events]);
  const tool = selectedTool === undefined ? undefined : timeline.turns.find((t) => t.tools.has(selectedTool))?.tools.get(selectedTool);
  const currentSpace = me.spaces.find((s) => s.id === spaceId);
  const newSession = useCallback(() => {
    go({ view: 'chat' });
    setSessionId(undefined);
    setSelectedTool(undefined);
  }, [go]);
  // DSH's ⌘N is taken by the browser; ⌥N opens the new-session landing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyN') {
        e.preventDefault();
        newSession();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newSession]);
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
      setRightOpen(true);
      setTab('drafts');
    },
    [qc, go],
  );
  const authoringEntry = useAuthoringEntry(spaceId ?? '', openAuthoring);
  const reviewerId = me.member.tenantRoles.includes('tenant_admin') ? me.member.id : undefined;
  // Spec 042: plugin titles for tool cards, the session's skills for `/name` links, the instance for "导出工作区".
  const mine = useMyPlugins(spaceId ?? '', spaceId !== undefined && (personal || startOpen || paletteOpen));
  const titles = useMemo(() => new Map((mine.data?.plugins ?? []).map((p) => [p.packageName, p.title ?? p.packageName])), [mine.data]);
  // Spec 051: DSH plugin apps (the plugins' own browser modules, in sandboxed frames) in the right panel.
  // 2026-11-27: they run on the current session's instance when it can host them; otherwise (no session, the plugin
  // detail page, an interrupted or shared-instance session) on the space's latest usable personal session; with none,
  // opening a plugin starts one (DSH's instance is always there).
  const appHost = appHostOf({ current: session, sessions: sessions.data ?? [], spaceId });
  const appSessionId = appHost?.id;
  const hostedHere = appHost !== undefined && appHost.id === sessionId;
  // DSH activates `immediately` client modules at start: with a personal session open the apps' modules run (hidden
  // probes) so composer decorations show and the start page's tiles are ready.
  // Spec 053 (DSH): in an authoring session the trials on their way show as tiles ("准备中…" / "更新中…" / the reason it
  // failed); every instance restart (session.recovered) reloads the plugins' modules in place.
  const restarts = timeline.notices.filter((n) => n.type === 'session.recovered');
  const lastRestartSeq = restarts.at(-1)?.seq ?? 0;
  const trialDrafts = authoringSession ? [...new Map([...timeline.drafts.values()].filter((d) => d.purpose === 'trial' && d.path !== undefined).toSorted((a, b) => a.seq - b.seq).map((d) => [d.path!, d])).values()] : [];
  const apps = usePluginApps({ sessionId: appSessionId, enabled: appSessionId !== undefined, probing: startOpen || hostedHere, hostStarting: appHost?.status === 'starting', onActivate: (key) => (setRightOpen(true), setTab(key)), revision: restarts.length, polling: trialDrafts.some((d) => d.state !== 'rejected' && lastRestartSeq < d.seq) });
  const pendingTiles: PendingTile[] = trialDrafts.flatMap((d): PendingTile[] => {
    const name = d.rootName ?? d.path!.split('/').at(-1)!;
    const live = apps.hasApp(name);
    if (d.state === 'rejected') return [{ key: d.path!, title: name, status: `未通过：${(d.codes ?? []).map(codeText).join('；') || '打包或扫描失败'}`, failed: true }];
    if (d.state === 'ready' && lastRestartSeq > d.seq && live) return [];
    if (d.state !== 'packing' && d.state !== 'scanning' && d.state !== 'ready') return [];
    const step = d.state === 'packing' ? '打包' : d.state === 'scanning' ? '扫描' : '等待创作实例重建';
    return [{ key: d.path!, title: name, status: `${live ? '更新中' : '准备中'}…（${step}）`, failed: false }];
  });
  const autoOf = (path: string) => {
    const d = trialDrafts.find((x) => x.path === path && x.auto === true);
    return d === undefined ? {} : { auto: { state: d.state, ...(d.codes === undefined ? {} : { codes: d.codes }) } };
  };
  // The first trial of the session opens the start page (DSH: the panel shows the new plugin's tile).
  const anyTrial = trialDrafts.length > 0;
  useEffect(() => {
    if (!anyTrial) return;
    setStartOpen(true);
    if (!rightOpen) setTab('start');
    // only when the first trial appears
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anyTrial]);
  // Spec 053: "修改此插件" takes the installed version from a personal session of the member (this one, or the space's latest).
  const forkFrom = session !== undefined && session.instanceClass === 'personal' && session.kind !== 'authoring' && session.status === 'active'
    ? session
    : (sessions.data ?? []).filter((s) => s.spaceId === spaceId && s.instanceClass === 'personal' && s.kind !== 'authoring' && s.status === 'active').toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const [forking, setForking] = useState(false);
  const modifyPlugin = async (packageName: string) => {
    if (forkFrom === undefined || forking) return;
    setForking(true);
    const hide = message.loading('正在打开创作会话并放入插件文件…', 0);
    try {
      const r = await authoringApi.fork({ sessionId: forkFrom.id, packageName });
      void message.success(r.mode === 'derived' ? `已基于「${r.basedOn.title}」建立草稿；提交后成为新条目「基于 ${r.basedOn.title} 修改」` : `已基于「${r.basedOn.title}」建立草稿；提交后作为新版本 ${r.version}`);
      openAuthoring(r.sessionId);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      hide();
      setForking(false);
    }
  };
  // 2026-11-27: a plugin with an app opened while no session can host it — a personal session is started for it first.
  const [launch, setLaunch] = useState<{ packageName: string; title: string; error?: string }>();
  const startHost = async (packageName: string, title: string) => {
    if (spaceId === undefined || currentSpace === undefined) return;
    setLaunch({ packageName, title });
    setRightOpen(true);
    setTab('launch');
    const failed = (error: string) => setLaunch((cur) => (cur?.packageName === packageName ? { packageName, title, error } : cur));
    try {
      const created = await api.createSession(spaceId, currentSpace.defaultPurpose);
      qc.setQueryData<Session[]>(['sessions'], (old) => [created, ...(old ?? []).filter((x) => x.id !== created.id)]);
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      if (!canHostApps(created)) failed('新会话不在你的个人实例上运行，无法打开插件界面');
    } catch (e) {
      failed(e instanceof ApiError ? e.message : String(e));
    }
  };
  // Once a host session is there, the waiting launch opens the app (its tab shows "正在启动插件…" until it is listed).
  useEffect(() => {
    if (launch === undefined || launch.error !== undefined || appSessionId === undefined) return;
    apps.openApp(launch.packageName, launch.title);
    setLaunch(undefined);
    // apps.openApp is bound to this render's host session
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [launch, appSessionId]);
  /** Opens a plugin known to have an app: on the host session's instance, or after starting one. */
  const openPluginApp = (packageName: string, title: string) => (appHost === undefined ? void startHost(packageName, title) : apps.openApp(packageName, title));
  const openPlugin = (p: MyPlugin) => {
    const title = p.title ?? p.packageName;
    const d = decideOpen({ plugin: p, live: apps.hasApp(p.packageName), host: appHost });
    if (d.kind !== 'static') return openPluginApp(p.packageName, title);
    setPluginTabs((list) => (list.some((x) => x.installId === p.installId) ? list : [...list, p]));
    setRightOpen(true);
    setTab(`plugin:${p.installId}`);
  };
  const sessionSkills = useQuery({ queryKey: ['skills', sessionId], queryFn: () => market.skills(sessionId!), enabled: personal && sessionId !== undefined, staleTime: 30_000 });
  const instances = useQuery({ queryKey: ['my-instances'], queryFn: market.myInstances, enabled: personal });
  const sessionInstance = instances.data?.find((i) => (authoringSession ? i.instanceClass === 'authoring' && i.spaceId === session?.spaceId : i.instanceClass === 'personal' && i.spaceId === session?.spaceId && i.purpose === session?.purpose));
  const instanceId = sessionInstance?.id;
  // P0-3: changes that wait for a restart (another session runs a turn, or the change came after this session opened).
  const pendingRestart = personal && !authoringSession && (sessionInstance?.pendingComposition === true || sessionInstance?.pendingRebuild === true || (mine.data?.plugins ?? []).some((p) => p.status === 'pending-restart'));
  const openSkill = useCallback(
    (name: string) => {
      const found = (sessionSkills.data?.skills ?? []).find((x) => x.name === name);
      setSkill(found ?? { name, description: '', source: 'workspace' });
      setRightOpen(true);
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

  const panelTabs: PanelTab[] = [
    // Spec 043 AC13: the drafts panel, only in an authoring session.
    ...(authoringSession && sessionId !== undefined && spaceId !== undefined
      ? [{ key: 'drafts', label: <span data-testid="tab-drafts">{zh.authoring.panel}</span>, content: <DraftsPanel sessionId={sessionId} spaceId={session!.spaceId} updates={timeline.drafts} suggestedPath={timeline.turns.flatMap((t) => t.steps.flatMap((s) => (s.kind === 'trial' ? [s.path] : []))).at(-1)} {...(timeline.authoringClosed === undefined ? {} : { closedReason: timeline.authoringClosed })} {...(timeline.fork === undefined ? {} : { fork: timeline.fork })} /> }]
      : []),
    {
      key: 'todos',
      label: (
        <Badge count={todoCount} size="small" offset={[8, 0]} color="var(--cinnabar)">
          {zh.todos}
        </Badge>
      ),
      content: (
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
    { key: 'evidence', label: zh.evidence, content: <EvidencePanel tool={tool} personal={personal} source={DATA_EVIDENCE} {...(sessionId === undefined ? {} : { sessionId })} /> },
    { key: 'skill', label: zh.wb.right.skill, content: <SkillPanel sessionId={personal ? sessionId : undefined} skill={skill} titles={titles} /> },
    {
      key: 'files',
      label: zh.wb.right.files,
      content: (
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
    ...pluginTabs.map((p) => ({
      key: `plugin:${p.installId}`,
      label: p.title ?? p.packageName,
      closable: true,
      // Spec 051: a plugin whose app the instance has renders its live panel (also for a tab opened before the list came).
      content: apps.hasApp(p.packageName)
        ? apps.appFrame(p.packageName, p.title ?? p.packageName)
        : <PluginTab plugin={p} {...(personal ? { onOpenSkill: openSkill } : {})} onDetail={() => go({ view: 'plugin', source: p.source as 'platform' | 'tenant', entryId: p.entryId })} />,
    })),
    ...apps.tabs,
    ...(launch === undefined
      ? []
      : [{
          key: 'launch',
          label: launch.title,
          closable: true,
          content: launch.error === undefined ? (
            <div className="gl-meta" data-testid="plugin-app-starting">
              正在启动插件…（正在为插件启动你的个人实例，首次可能需要一两分钟）
            </div>
          ) : (
            <div className="gl-placeholder" data-testid="plugin-app-start-error">
              <div>插件启动失败：{launch.error}</div>
              <Button size="small" style={{ marginTop: 8 }} onClick={() => void startHost(launch.packageName, launch.title)} data-testid="plugin-app-retry">
                重试
              </Button>
            </div>
          ),
        }]),
    ...(startOpen
      ? [{
          key: 'start',
          label: zh.wb.right.start,
          closable: true,
          content: (
            <StartPage
              plugins={mine.data?.plugins ?? []}
              onFiles={() => setTab('files')}
              onPlugin={openPlugin}
              onMore={() => go({ view: 'plugins', tab: 'discover' })}
              appTiles={apps.tiles}
              onAppTile={apps.open}
              appIds={new Set(apps.tiles.map((t) => t.appId))}
              appFailures={apps.failed}
              pendingTiles={pendingTiles}
            />
          ),
        }]
      : []),
  ];
  // The plugin (root package) of the active right-panel tab, if it is a plugin's tab.
  const activePluginPackage = tab.startsWith('plugin:') ? pluginTabs.find((p) => `plugin:${p.installId}` === tab)?.packageName : apps.isAppTab(tab) ? apps.appIdOf(tab) : undefined;
  const rightPanel = rightOpen ? (
    <RightPanel
      tabs={panelTabs}
      active={tab}
      onActive={setTab}
      onCloseTab={(key) => {
        if (key === 'start') setStartOpen(false);
        else if (key === 'launch') setLaunch(undefined);
        else if (apps.isAppTab(key)) apps.close(key);
        else setPluginTabs((list) => list.filter((p) => `plugin:${p.installId}` !== key));
        if (tab === key) setTab('todos');
      }}
      onAdd={() => {
        setStartOpen(true);
        setTab('start');
      }}
      wide={rightWide}
      {...(activePluginPackage === undefined || forkFrom === undefined || authoringSession ? {} : {
        actions: (
          <Tooltip title="在创作会话中基于已安装的版本修改">
            <button type="button" className="gl-text-btn" disabled={forking} onClick={() => void modifyPlugin(activePluginPackage)} data-testid="panel-modify-plugin">
              修改此插件
            </button>
          </Tooltip>
        ),
      })}
      onWide={() => setRightWide((v) => !v)}
      onClose={() => setRightOpen(false)}
      {...(rightWidth === undefined ? {} : { width: rightWidth })}
      maxWidth={`max(${PANEL_MIN}px, calc(100vw - ${sideCollapsed ? 56 : 264}px - ${MAIN_MIN}px))`}
    />
  ) : null;
  const splitter = rightOpen ? (
    <Splitter
      width={rightWidth ?? PANEL_DEFAULT}
      onResize={(w) => {
        setRightWide(false);
        setRightWidth(w);
      }}
      onReset={() => {
        setRightWide(false);
        setRightWidth(undefined);
      }}
    />
  ) : null;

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
  const canFactory = currentSpace !== undefined && currentSpace.grantExpiresAt === null && currentSpace.roles.some((r) => r === 'developer' || r === 'space_owner');

  // The console keeps its own navigation: full width with a way back.
  if (view === 'console' && canManage) {
    return (
      <ConfigProvider theme={elder ? ELDER_THEME : {}}>
      <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
        <div className="gl-head" style={{ paddingBottom: 8, borderBottom: '1px solid var(--rule)' }}>
          <Button size="small" onClick={() => switchView('workbench')}>
            ← {zh.shell.backToWorkbench}
          </Button>
          <span className="gl-head-title">{zh.shell.console}</span>
          <span style={{ flex: 1 }} />
          <span className="gl-meta">{me.member.displayName}</span>
        </div>
        <div style={{ flex: 1, minHeight: 0 }}>
          <Suspense fallback={null}>
            <ConsoleApp me={me} />
          </Suspense>
        </div>
      </div>
      </ConfigProvider>
    );
  }

  const openSession = (id: string) => {
    go({ view: 'chat' });
    setSessionId(id);
    setSelectedTool(undefined);
    setConvTab('chat');
  };
  const sidebar = (
    <Sidebar
      me={me}
      spaceId={spaceId}
      sessions={sessions.data ?? []}
      selectedSessionId={route.view === 'chat' || route.view === 'settings' ? sessionId : undefined}
      active={view === 'factory' ? 'factory' : route.view === 'automation' ? 'automation' : route.view === 'plugins' || route.view === 'plugin' ? 'plugins' : route.view === 'settings' ? 'settings' : 'chat'}
      now={now}
      canFactory={canFactory}
      canConsole={canManage}
      collapsed={sideCollapsed}
      onCollapse={() => setSideCollapsed((v) => !v)}
      onNewSession={newSession}
      onPlugins={() => go({ view: 'plugins', tab: 'installed' })}
      onAutomation={() => go({ view: 'automation' })}
      onDiscover={() => go({ view: 'plugins', tab: 'discover' })}
      {...(authoringEntry.enabled ? { onCreatePlugin: () => void authoringEntry.start() } : {})}
      {...(authoringEntry.reason === undefined ? {} : { createPluginDisabledReason: authoringEntry.reason })}
      onFactory={() => switchView(view === 'factory' ? 'workbench' : 'factory')}
      onConsole={() => switchView('console')}
      onSettings={() => go({ view: 'settings' })}
      onRequestAccess={() => setRequesting(true)}
      onLogout={() => void logout()}
      onSpace={(id) => void switchSpace(id)}
      onSession={openSession}
      onCloseSession={(id) => void closeSession(id)}
      onSpaceHome={(id) => {
        if (id !== spaceId) void switchSpace(id);
        go({ view: 'space', spaceId: id });
        setRightOpen(false);
      }}
      {...(route.view === 'space' ? { spaceHomeId: route.spaceId } : {})}
      {...(hospital
        ? {
            spacesLabel: '空间',
            hospitalNav: (
              <HospitalNav
                active={route.view === 'hospital' ? route.page : route.view === 'automation' ? 'automation' : route.view === 'plugins' || route.view === 'plugin' ? 'plugins' : view === 'factory' ? 'factory' : undefined}
                canFactory={canFactory}
                canConsole={canManage}
                onNewSession={newSession}
                onPage={(page) => go({ view: 'hospital', page })}
                onAutomation={() => go({ view: 'automation' })}
                onPlugins={() => go({ view: 'plugins', tab: 'installed' })}
                onFactory={() => switchView(view === 'factory' ? 'workbench' : 'factory')}
                onConsole={() => switchView('console')}
                onRequestAccess={() => setRequesting(true)}
              />
            ),
            afterSpaces: <HospitalHistoryItem active={route.view === 'hospital' && route.page === 'history'} onClick={() => go({ view: 'hospital', page: 'history' })} />,
          }
        : {})}
    />
  );
  const panelToggle = (
    <Tooltip title={zh.shell.rightPanel}>
      <Badge count={rightOpen ? 0 : todoCount} size="small" color="var(--cinnabar)">
        <button type="button" className={`gl-icon-btn${rightOpen ? ' is-on' : ''}`} aria-label={zh.shell.rightPanel} onClick={() => setRightOpen((v) => !v)} data-testid="right-toggle">
          <IconPanelRight size={18} />
        </button>
      </Badge>
    </Tooltip>
  );

  let main: ReactNode;
  if (view === 'factory' && spaceId !== undefined && currentSpace !== undefined) {
    main = (
      // Spec 038: connector plugins next to presets in the Agent factory.
      <Tabs
        style={{ padding: '0 16px', overflow: 'auto' }}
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
    );
  } else if (me.spaces.length === 0 || spaceId === undefined || currentSpace === undefined) {
    // Auditors and owners may have no space of their own: the to-do centre stays reachable.
    main = (
      <div style={{ display: 'grid', placeItems: 'center', flex: 1 }}>
        <Empty description={zh.noSpace} />
      </div>
    );
  } else if (route.view === 'hospital') {
    main = (
      <HospitalPageView
        page={route.page}
        spaces={me.spaces}
        sessions={sessions.data ?? []}
        selectedSessionId={sessionId}
        canKnowledge={access.tenantAdmin || access.ownedSpaces.length > 0}
        onDiscover={() => go({ view: 'plugins', tab: 'discover' })}
        onKnowledge={() => switchView('console', 'knowledge')}
        onSession={openSession}
        onCloseSession={(id) => void closeSession(id)}
      />
    );
  } else if (route.view === 'space') {
    // Spec 057 P0-3: the space's collaboration view (the server decides whether the member may see it).
    main = <SpaceWorkspace key={route.spaceId} me={me} spaceId={route.spaceId} sessions={sessions.data ?? []} onOpenSession={openSession} onLibrary={() => go({ view: 'hospital', page: 'library' })} />;
  } else if (route.view === 'automation') {
    main = (
      <div style={{ display: 'grid', placeItems: 'center', flex: 1 }} data-testid="automation-page">
        <Empty description={<><div style={{ fontWeight: 600 }}>自动化任务即将推出</div><div className="gl-meta">将来可以让 Agent 按计划或在事件发生时自动执行任务（只在你的个人实例与古灵的审批边界内）。</div></>} />
      </div>
    );
  } else if (route.view === 'plugins') {
    // Spec 051 revision (item 4): load status from the space's latest active personal session (its instance).
    const statusSession = (sessions.data ?? []).filter((s) => s.spaceId === spaceId && s.instanceClass === 'personal' && s.kind !== 'authoring' && s.status === 'active').toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    main = <PluginsPage statusSessionId={statusSession?.id} spaceId={spaceId} tab={route.tab} onTab={(t) => go({ view: 'plugins', tab: t })} onOpen={(source, entryId) => go({ view: 'plugin', source: source as 'platform' | 'tenant', entryId })} onAuthoring={openAuthoring} {...(reviewerId === undefined ? {} : { reviewerId })} canInstallData={me.member.tenantRoles.includes('tenant_admin')} />;
  } else if (route.view === 'plugin') {
    main = (
      <PluginDetail
        source={route.source}
        entryId={route.entryId}
        spaceId={spaceId}
        onBack={() => go({ view: 'plugins', tab: 'installed' })}
        canInstallData={me.member.tenantRoles.includes('tenant_admin')}
        canOpen={apps.hasApp}
        {...(forkFrom === undefined ? {} : { onModify: (packageName: string) => void modifyPlugin(packageName) })}
        onOpen={openPluginApp}
      />
    );
  } else if (session) {
    const sessionSpaceName = me.spaces.find((x) => x.id === session.spaceId)?.name;
    const domainOnly = session.domainOnly === true || timeline.notices.some((n) => n.type === 'session.domain-only');
    main = (
      <>
        <div className="gl-head" data-testid="session-header">
          <span className="gl-head-title" title={session.title ?? undefined}>
            {displayTitle(session.title)}
          </span>
          {/* 2026-11-26: the session's own space (工作区), which may differ from the one picked in the sidebar. */}
          {sessionSpaceName !== undefined ? (
            <Tooltip title={zh.shell.sessionSpaceHint}>
              <span className="gl-chip" data-testid="session-header-space">
                {sessionSpaceName}
              </span>
            </Tooltip>
          ) : null}
          {authoringSession ? (
            <AuthoringLabel />
          ) : (
            <Tooltip title={zh.shell.purposeHint}>
              <span className="gl-chip" data-testid="session-header-purpose">
                {zh.purpose[session.purpose]}
              </span>
            </Tooltip>
          )}
          {/* Spec 036 AC11: the agent (preset) and version; a trial session is marked as such. */}
          {session.presetTitle ? (
            <span className="gl-chip is-blue" data-testid="session-header-preset">
              {session.trial ? zh.preset.trialHeader(session.presetTitle) : zh.preset.revisionLabel(session.presetTitle, session.presetRevision)}
            </span>
          ) : null}
          {/* Spec 042 AC12 / 2026-11-23 P1-7: a subtle, persistent chip (persisted mark or its event; M3). */}
          {domainOnly ? (
            <Tooltip title={zh.wb.domainOnlyHint}>
              <span className="gl-chip" data-testid="domain-only">
                <IconShield size={12} />
                {zh.wb.domainOnly}
              </span>
            </Tooltip>
          ) : null}
          <span style={{ flex: 1 }} />
          <ConnectionBadge status={stream.status} ended={stream.ended} onReconnect={stream.reconnect} />
          {breakGlass.actions}
          {/* Spec 043 AC1: the session menu carries the authoring entry. */}
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'agent', label: <span data-testid="more-by-agent">{zh.authoring.entry}</span>, disabled: !authoringEntry.enabled, onClick: () => void authoringEntry.start() },
                ...(session.status === 'active' || session.status === 'starting' ? [{ key: 'close', label: zh.shell.closeSession, onClick: () => void closeSession(session.id) }] : []),
              ],
            }}
          >
            <button type="button" className="gl-icon-btn" aria-label={zh.shell.sessionMenu} data-testid="session-more">
              <IconMore size={18} />
            </button>
          </Dropdown>
          {panelToggle}
        </div>
        <div className="gl-head-tabs" role="tablist">
          {(['chat', 'trace'] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={convTab === k} className={`gl-head-tab${convTab === k ? ' is-active' : ''}`} onClick={() => setConvTab(k)}>
              {k === 'chat' ? zh.shell.conversation : zh.shell.trace}
            </button>
          ))}
        </div>
        {breakGlass.banner}
        <div style={{ flex: 1, minHeight: 0 }}>
          <Conversation
            session={session}
            events={stream.events}
            selectedTool={selectedTool}
            onSelectTool={(id) => {
              setSelectedTool(id);
              setRightOpen(true);
              setTab('evidence');
            }}
            titles={titles}
            composerDock={hostedHere ? apps.docks : null}
            trace={convTab === 'trace'}
            hideDomainOnlyNotice={domainOnly}
            {...(authoringSession ? { welcome: zh.authoring.welcome } : {})}
            {...(activeModel === undefined ? {} : { model: activeModel })}
            {...(personal && sessionInstance?.capabilityPolicy === 'personal-no-local-tools' ? { permissionMode: '只读工作区（本地工具关闭）' } : {})}
            banner={
              pendingRestart ? (
                <div className="gl-banner" data-testid="session-restart-banner">
                  <span>{zh.wb.settings.pendingBanner}</span>
                  <RestartControl spaceId={session.spaceId} compact />
                </div>
              ) : null
            }
            renderPermission={renderPermission}
            {...(authoringSession && sessionId !== undefined ? { renderTrial: (step: { requestId: string; path: string; expiresAt: string }) => <TrialCard sessionId={sessionId} step={step} onStarted={() => (setRightOpen(true), setTab('drafts'))} {...autoOf(step.path)} /> } : {})}
            {...(personal ? { onOpenSkill: openSkill } : {})}
          />
        </div>
      </>
    );
  } else {
    main = (
      <>
        <div className="gl-head">
          <span style={{ flex: 1 }} />
          {panelToggle}
        </div>
        <Landing key={spaceId} me={me} spaceId={spaceId} now={now} onSpace={(id) => void switchSpace(id)} onOptions={() => setCreating(true)} onCreated={(s) => setSessionId(s.id)} />
      </>
    );
  }

  return (
    // Spec 023 AC10 / AC17: one reveal store per session view (keyed: leaving the session drops every shown value; the
    // right-hand panel's tabs share it, so switching tabs does not).
    <RevealProvider key={sessionId ?? 'none'} sessionId={sessionId ?? ''} purpose={session?.purpose ?? ''} {...(session?.kind === undefined ? {} : { kind: session.kind })}>
      <ConfigProvider theme={elder ? ELDER_THEME : {}}>
      <div className={hospital ? 'gl-shell' : 'gl-shell is-plain'}>
      {hospital ? (
        <TopBar
          me={me}
          notifications={todoCount}
          onSearch={() => setPaletteOpen(true)}
          onNotifications={() => {
            setRightOpen(true);
            setTab('todos');
          }}
        />
      ) : null}
      <div className="gl-app">
        {sidebar}
        <main className="gl-main">
          {route.view === 'plugins' || route.view === 'plugin' || route.view === 'automation' || route.view === 'hospital' || route.view === 'space' || view === 'factory' ? (
            <div className="gl-head" style={{ paddingTop: 8 }}>
              <span style={{ flex: 1 }} />
              {panelToggle}
            </div>
          ) : null}
          <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: route.view === 'plugins' || route.view === 'plugin' || route.view === 'hospital' ? 'auto' : undefined }}>{main}</div>
        </main>
        {splitter}
        {rightPanel}
        {/* Spec 051: the apps' hidden probe frames (start page tiles, composer decorations), mounted once here. */}
        {apps.probes}
      </div>
      </div>
      {/* Spec 042 2026-11-23: settings is a modal over the current view (DSH). */}
      <Modal open={route.view === 'settings'} title={zh.shell.settings} footer={null} width={880} onCancel={() => go({ view: 'chat' })} destroyOnHidden>
        {spaceId !== undefined ? <SettingsPage spaceId={spaceId} me={me} onAuthoring={openAuthoring} {...(canFactory ? { onFactory: () => switchView('factory') } : { factoryReason: '需要本空间的开发者或负责人角色' })} /> : <Empty description={zh.noSpace} />}
      </Modal>
      {creating ? (
        <NewSessionDialog
          open
          spaceId={spaceId ?? ''}
          defaultPurpose={currentSpace?.defaultPurpose ?? 'clinical'}
          onCancel={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            void qc.invalidateQueries({ queryKey: ['sessions'] });
            go({ view: 'chat' });
            setSessionId(s.id);
          }}
        />
      ) : null}
      <SpaceGrantDialog open={requesting} onClose={() => setRequesting(false)} onChanged={refreshGrants} />
      {hospital ? (
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          sessions={sessions.data ?? []}
          plugins={mine.data?.plugins}
          spaces={me.spaces}
          onSession={openSession}
          onPlugin={openPlugin}
          onSpace={(id) => void switchSpace(id)}
        />
      ) : null}
      </ConfigProvider>
    </RevealProvider>
  );
}
