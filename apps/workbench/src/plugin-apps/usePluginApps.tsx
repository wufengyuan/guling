// Spec 051: plugin apps in the right panel, as in DSH. While the "开始" page is open, one hidden probe frame per app runs
// the module and reports its guide entries (`sidebarRightTabs.register({ guide })`) and left-panel entries
// (`sidebar.panellist`); the page shows them as tiles; picking one opens a tab whose frame renders that body.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState, type ReactNode } from 'react';
import { pluginApps } from '../api/plugin-apps.ts';
import { svgDataUrl, type FrameView, type GuideTile, type PanelEntry } from '../plugin-frame/protocol.ts';
import { PluginAppFrame } from './PluginAppFrame.tsx';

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
  view: FrameView;
}

interface SessionState {
  sessionId: string | undefined;
  registered: Record<string, { guide: GuideTile[]; panels: PanelEntry[] }>;
  failed: Record<string, string>;
  open: OpenTab[];
}

const tileKey = (appId: string, view: FrameView) => `app:${appId}:${view.slot === 'tab' ? `tab:${view.kind}` : `main:${view.id}`}`;

export function usePluginApps(o: { sessionId: string | undefined; enabled: boolean; probing: boolean; onActivate(key: string): void }) {
  const list = useQuery({ queryKey: ['plugin-apps', o.sessionId], queryFn: () => pluginApps.list(o.sessionId!), enabled: o.enabled && o.sessionId !== undefined, staleTime: 15_000, retry: false, meta: { quiet: true } });
  // State belongs to one session: another session starts from empty state (derived, not reset in an effect).
  const [state, setState] = useState<SessionState>({ sessionId: o.sessionId, registered: {}, failed: {}, open: [] });
  const cur = state.sessionId === o.sessionId ? state : { sessionId: o.sessionId, registered: {}, failed: {}, open: [] };
  const { registered, failed, open } = cur;
  const update = useCallback(
    (fn: (s: SessionState) => Partial<SessionState>) => setState((prev) => {
      const base = prev.sessionId === o.sessionId ? prev : { sessionId: o.sessionId, registered: {}, failed: {}, open: [] };
      return { ...base, ...fn(base) };
    }),
    [o.sessionId],
  );
  const apps = o.sessionId === undefined ? [] : (list.data?.apps ?? []);

  const tiles: AppTile[] = apps.flatMap((a) => {
    const r = registered[a.id];
    if (r === undefined) return [];
    const guide = r.guide.toSorted((x, y) => x.order - y.order).map((g): AppTile => ({ key: tileKey(a.id, { slot: 'tab', kind: g.kind }), appId: a.id, title: g.title, ...(g.description ? { description: g.description } : {}), ...(g.iconSvg ? { iconSvg: g.iconSvg } : {}), view: { slot: 'tab', kind: g.kind } }));
    const panels = r.panels.toSorted((x, y) => x.order - y.order).map((p): AppTile => ({ key: tileKey(a.id, { slot: 'main', id: p.id }), appId: a.id, title: p.label, ...(p.iconSvg ? { iconSvg: p.iconSvg } : {}), view: { slot: 'main', id: p.id } }));
    return [...guide, ...panels];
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
            key={`probe:${sessionId}:${a.id}`}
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
  const tabs = sessionId === undefined ? [] : open.map((t) => ({
    key: t.key,
    label: t.title,
    closable: true,
    content: (
      <PluginAppFrame
        key={`${sessionId}:${t.key}:${JSON.stringify(t.view)}`}
        sessionId={sessionId}
        appId={t.appId}
        title={t.title}
        view={t.view}
        onOpenTab={(kind, params) => {
          const g = registered[t.appId]?.guide.find((x) => x.kind === kind);
          openView(t.appId, g?.title ?? t.title, { slot: 'tab', kind, ...(params === undefined ? {} : { params }) });
        }}
      />
    ),
  }));

  return {
    apps,
    tiles,
    /** Apps that registered nothing to open, or failed (shown by the start page as an explanation). */
    failed: apps.filter((a) => failed[a.id] !== undefined && !tiled.has(a.id)).map((a) => ({ appId: a.id, title: a.title, message: failed[a.id]! })),
    probes,
    tabs,
    isAppTab: (key: string) => key.startsWith('app:'),
    open: (tile: AppTile) => openView(tile.appId, tile.title, tile.view),
    close: (key: string) => update((x) => ({ open: x.open.filter((t) => t.key !== key) })),
  };
}

export const tileIcon = (svg: string | undefined) => (svg === undefined ? undefined : svgDataUrl(svg));
