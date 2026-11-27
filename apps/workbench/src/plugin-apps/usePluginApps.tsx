// Spec 051: plugin apps in the right panel, as in DSH. While the "开始" page is open, one hidden probe frame per app runs
// the module and reports its guide entries (`sidebarRightTabs.register({ guide })`) and left-panel entries
// (`sidebar.panellist`); the page shows them as tiles; picking one opens a tab whose frame renders that body.
// Opening a plugin that has an app by any other way (its plugin tile before the probe answered, an open plugin tab, the
// plugin detail page's "打开") renders the app directly: a probe frame learns its entries, then the first guide entry
// (else the first left-panel entry) is rendered — the plugin's live panel, as DSH opens it.
import { useQuery } from '@tanstack/react-query';
import { Button } from 'antd';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { pluginApps } from '../api/plugin-apps.ts';
import { svgDataUrl, type DockEntry, type FrameView, type GuideTile, type PanelEntry } from '../plugin-frame/protocol.ts';
import { PluginAppFrame } from './PluginAppFrame.tsx';
import { appPanelState } from './open-plugin.ts';

export interface AppTile {
  key: string;
  appId: string;
  title: string;
  description?: string;
  iconSvg?: string;
  view: FrameView;
}
interface OpenTab {
  key: string;
  appId: string;
  title: string;
  /** `null`: the app's default view (first guide entry, else first left-panel entry), known once the module registered. */
  view: FrameView | null;
}

interface SessionState {
  sessionId: string | undefined;
  /** Spec 053: the instance's restart count seen (a restart reloads every module: registrations start over). */
  revision?: number;
  registered: Record<string, { guide: GuideTile[]; panels: PanelEntry[]; docks?: DockEntry[]; settings?: PanelEntry[] }>;
  failed: Record<string, string>;
  open: OpenTab[];
}

const tileKey = (appId: string, view: FrameView) => `app:${appId}:${view.slot === 'tab' ? `tab:${view.kind}` : `${view.slot}:${view.id}`}`;
const autoKey = (appId: string) => `app:${appId}:auto`;

/** The view a plugin opens with: its first guide entry, else its first left-panel entry. */
export function defaultView(r: { guide: GuideTile[]; panels: PanelEntry[] }): FrameView | undefined {
  const g = r.guide.toSorted((x, y) => x.order - y.order)[0];
  if (g !== undefined) return { slot: 'tab', kind: g.kind };
  const p = r.panels.toSorted((x, y) => x.order - y.order)[0];
  return p === undefined ? undefined : { slot: 'main', id: p.id };
}

export function usePluginApps(o: {
  sessionId: string | undefined;
  enabled: boolean;
  probing: boolean;
  onActivate(key: string): void;
  revision?: number;
  /** Spec 053: a trial is on its way — poll the list. */
  polling?: boolean;
  /** The host session is still starting (its instance is not ready): an app tab waits instead of saying it is missing. */
  hostStarting?: boolean;
}) {
  const rev = o.revision ?? 0;
  // An app tab waiting for its app (the instance still starting) polls the list until the app shows up.
  const [waiting, setWaiting] = useState(false);
  const list = useQuery({ queryKey: ['plugin-apps', o.sessionId, rev, o.hostStarting === true], queryFn: () => pluginApps.list(o.sessionId!), enabled: o.enabled && o.sessionId !== undefined, staleTime: 15_000, refetchInterval: o.polling === true || waiting ? 5_000 : false, retry: false, meta: { quiet: true } });
  // State belongs to one session: another session starts from empty state (derived, not reset in an effect).
  const [state, setState] = useState<SessionState>({ sessionId: o.sessionId, registered: {}, failed: {}, open: [] });
  const cur = state.sessionId === o.sessionId ? ((state.revision ?? 0) === rev ? state : { ...state, revision: rev, registered: {}, failed: {} }) : { sessionId: o.sessionId, revision: rev, registered: {}, failed: {}, open: [] };
  const { registered, failed, open } = cur;
  const update = useCallback(
    (fn: (s: SessionState) => Partial<SessionState>) => setState((prev) => {
      const base = prev.sessionId === o.sessionId ? ((prev.revision ?? 0) === rev ? prev : { ...prev, revision: rev, registered: {}, failed: {} }) : { sessionId: o.sessionId, revision: rev, registered: {}, failed: {}, open: [] };
      return { ...base, ...fn(base) };
    }),
    [o.sessionId, rev],
  );
  const apps = o.sessionId === undefined ? [] : (list.data?.apps ?? []);

  const tiles: AppTile[] = apps.flatMap((a) => {
    const r = registered[a.id];
    if (r === undefined) return [];
    const guide = r.guide.toSorted((x, y) => x.order - y.order).map((g): AppTile => ({ key: tileKey(a.id, { slot: 'tab', kind: g.kind }), appId: a.id, title: g.title, ...(g.description ? { description: g.description } : {}), ...(g.iconSvg ? { iconSvg: g.iconSvg } : {}), view: { slot: 'tab', kind: g.kind } }));
    const panels = r.panels.toSorted((x, y) => x.order - y.order).map((p): AppTile => ({ key: tileKey(a.id, { slot: 'main', id: p.id }), appId: a.id, title: p.label, ...(p.iconSvg ? { iconSvg: p.iconSvg } : {}), view: { slot: 'main', id: p.id } }));
    // DSH settings pages (`settings.section`): one tile each, "<label> · 设置".
    const settings = (r.settings ?? []).toSorted((x, y) => x.order - y.order).map((p): AppTile => ({ key: tileKey(a.id, { slot: 'settings', id: p.id }), appId: a.id, title: `${p.label} · 设置`, description: '插件设置', view: { slot: 'settings', id: p.id } }));
    return [...guide, ...panels, ...settings];
  });

  const openView = useCallback(
    (appId: string, title: string, view: FrameView) => {
      const key = tileKey(appId, view);
      update(({ open: tabs }) => ({ open: tabs.some((t) => t.key === key) ? tabs.map((t) => (t.key === key ? { ...t, view } : t)) : [...tabs, { key, appId, title, view }] }));
      o.onActivate(key);
    },
    [o, update],
  );

  const sessionId = o.sessionId;
  const probes: ReactNode =
    sessionId === undefined || !o.probing
      ? null
      : apps.filter((a) => registered[a.id] === undefined && failed[a.id] === undefined).map((a) => (
          <PluginAppFrame
            key={`probe:${sessionId}:${rev}:${a.id}`}
            sessionId={sessionId}
            appId={a.id}
            title={a.title}
            view={null}
            hidden
            onRegistered={(r) => update((x) => ({ registered: { ...x.registered, [a.id]: r } }))}
            onFailed={(message) => update((x) => ({ failed: { ...x.failed, [a.id]: message } }))}
          />
        ));

  const tiled = new Set(tiles.map((t) => t.appId));
  const appIds = new Set(apps.map((a) => a.id));
  /** The live frame of an app view; `view === null`: the app's default view (probed first). */
  const frame = (key: string, appId: string, title: string, view: FrameView | null): ReactNode => {
    if (sessionId === undefined) return null;
    const onOpenTab = (kind: string, params?: unknown) => {
      const g = registered[appId]?.guide.find((x) => x.kind === kind);
      openView(appId, g?.title ?? title, { slot: 'tab', kind, ...(params === undefined ? {} : { params }) });
    };
    let shown = view;
    if (shown === null) {
      // 2026-11-27: before the host's app list has this app — starting, failed (with 重试) or not loaded — never the static card.
      const wait = appPanelState({ hostStarting: o.hostStarting === true, listStatus: list.status, ...(list.error instanceof Error ? { listError: list.error.message } : {}), fetching: list.isFetching, listed: appIds.has(appId) });
      if (wait.kind !== 'ready') return <AppWaiting state={wait} onRetry={() => void list.refetch()} onWaiting={setWaiting} />;
      const r = registered[appId];
      if (failed[appId] !== undefined) return <div className="gl-placeholder" data-testid="plugin-app-failed">插件界面加载失败：{failed[appId]}</div>;
      if (r === undefined) {
        return (
          <div className="gl-meta" data-testid="plugin-app-opening">
            正在打开插件界面…
            <PluginAppFrame
              key={`auto-probe:${sessionId}:${rev}:${appId}`}
              sessionId={sessionId}
              appId={appId}
              title={title}
              view={null}
              hidden
              onRegistered={(x) => update((st) => ({ registered: { ...st.registered, [appId]: x } }))}
              onFailed={(message) => update((st) => ({ failed: { ...st.failed, [appId]: message } }))}
            />
          </div>
        );
      }
      const d = defaultView(r);
      if (d === undefined) return <div className="gl-placeholder" data-testid="plugin-app-empty">该插件没有可在右侧打开的界面。</div>;
      shown = d;
    }
    return <PluginAppFrame key={`${sessionId}:${rev}:${key}:${JSON.stringify(shown)}`} sessionId={sessionId} appId={appId} title={title} view={shown} onOpenTab={onOpenTab} />;
  };
  const tabs = sessionId === undefined ? [] : open.map((t) => ({ key: t.key, label: t.title, closable: true, content: frame(t.key, t.appId, t.title, t.view) }));
  /** Composer decorations (`conversation.composer.dock`, DSH Creator's decoration template), in registration order. */
  const docks: ReactNode =
    sessionId === undefined
      ? null
      : apps.flatMap((a) =>
          (registered[a.id]?.docks ?? []).toSorted((x, y) => x.order - y.order).map((d) => (
            <PluginAppFrame key={`dock:${sessionId}:${rev}:${a.id}:${d.id}`} sessionId={sessionId} appId={a.id} title={`${a.title} · 装饰`} view={{ slot: 'dock', id: d.id }} compact />
          )),
        ).slice(0, 8); // security review L7: at most 8 decoration frames in all
  /** Opens a plugin's app in a tab of its own (default view). */
  const openApp = (appId: string, title: string) => {
    const key = autoKey(appId);
    update(({ open: tabs0 }) => ({ open: tabs0.some((t) => t.key === key) ? tabs0 : [...tabs0, { key, appId, title, view: null }] }));
    o.onActivate(key);
  };

  return {
    apps,
    tiles,
    /** Apps that registered nothing to open, or failed (shown by the start page as an explanation). */
    failed: apps.filter((a) => failed[a.id] !== undefined && !tiled.has(a.id)).map((a) => ({ appId: a.id, title: a.title, message: failed[a.id]! })),
    probes,
    docks,
    tabs,
    isAppTab: (key: string) => key.startsWith('app:'),
    /** Spec 053: the app (root package name) shown in an open tab. */
    appIdOf: (key: string) => open.find((t) => t.key === key)?.appId,
    open: (tile: AppTile) => openView(tile.appId, tile.title, tile.view),
    /** Whether the session's instance has this plugin's app (root package name). */
    hasApp: (packageName: string) => appIds.has(packageName),
    openApp,
    /** The app's live default view, for a plugin tab opened before the app list answered. */
    appFrame: (packageName: string, title: string) => frame(autoKey(packageName), packageName, title, null),
    close: (key: string) => update((x) => ({ open: x.open.filter((t) => t.key !== key) })),
  };
}

/** An app tab before its app is listed: "正在启动插件…" (polling), or the reason with 重试. */
function AppWaiting({ state, onRetry, onWaiting }: { state: Exclude<ReturnType<typeof appPanelState>, { kind: 'ready' }>; onRetry(): void; onWaiting(on: boolean): void }) {
  const starting = state.kind === 'starting';
  useEffect(() => {
    onWaiting(starting);
    return () => onWaiting(false);
  }, [starting, onWaiting]);
  if (starting) return <div className="gl-meta" data-testid="plugin-app-starting">正在启动插件…</div>;
  return (
    <div className="gl-placeholder" data-testid={state.kind === 'error' ? 'plugin-app-list-error' : 'plugin-app-missing'}>
      <div>{state.kind === 'error' ? `插件界面暂时打不开：${state.message}` : '个人实例中还没有加载这个插件的界面。如果刚安装或更新了插件，请在「插件」页重启实例后再试。'}</div>
      <Button size="small" style={{ marginTop: 8 }} onClick={onRetry} data-testid="plugin-app-retry">
        重试
      </Button>
    </div>
  );
}

export const tileIcon = (svg: string | undefined) => (svg === undefined ? undefined : svgDataUrl(svg));
