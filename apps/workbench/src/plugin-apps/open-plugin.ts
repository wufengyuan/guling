// Spec 051 (2026-11-27 fix): opening a plugin that has a DSH app always leads to its runnable panel, as in DSH, where
// the one instance is always there. In Guling the apps run on the member's own personal instance, reached through one
// of their sessions: the current session when it can host apps, else the space's most recent usable personal session,
// else a new session is started for it. Only plugins without a browser module open the static description tab.

/** The session fields the decision reads (a subset of the API's Session). */
export interface HostCandidate {
  id: string;
  spaceId: string;
  status: string;
  createdAt: string;
  kind?: string | null | undefined;
  instanceClass?: string | null | undefined;
}

/** Whether the plugin brings a browser module (its DSH app), from the market metadata — no live instance needed. */
export function hasBrowserModule(p: { contentKinds?: readonly string[] | undefined }): boolean {
  return (p.contentKinds ?? []).includes('browser-module');
}

/** A session whose instance serves plugin apps: the member's own personal or authoring instance, session not ended. */
export function canHostApps(s: HostCandidate | undefined): s is HostCandidate {
  if (s === undefined) return false;
  const own = s.instanceClass === 'personal' || s.kind === 'authoring' || s.instanceClass === 'authoring';
  return own && (s.status === 'active' || s.status === 'starting');
}

/** The space's most recent usable personal (non-authoring) session. */
export function latestHost(sessions: readonly HostCandidate[], spaceId: string | undefined): HostCandidate | undefined {
  if (spaceId === undefined) return undefined;
  return sessions
    .filter((s) => s.spaceId === spaceId && s.kind !== 'authoring' && s.instanceClass === 'personal' && (s.status === 'active' || s.status === 'starting'))
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

/** The session whose instance runs the right panel's plugin apps; `undefined`: none yet (opening a plugin starts one). */
export function appHostOf(o: { current: HostCandidate | undefined; sessions: readonly HostCandidate[]; spaceId: string | undefined }): HostCandidate | undefined {
  return canHostApps(o.current) ? o.current : latestHost(o.sessions, o.spaceId);
}

export type OpenDecision =
  /** No browser module: the static description tab. */
  | { kind: 'static' }
  /** Open the app on the host session's instance (the panel shows "正在启动插件…" until the app list has it). */
  | { kind: 'app'; sessionId: string }
  /** No usable session: start one in the space, then open the app. */
  | { kind: 'start-session' };

/** What opening a plugin does (`live`: the host's app list already has it). */
export function decideOpen(o: { plugin: { contentKinds?: readonly string[] | undefined }; live: boolean; host: HostCandidate | undefined }): OpenDecision {
  if (!o.live && !hasBrowserModule(o.plugin)) return { kind: 'static' };
  return o.host === undefined ? { kind: 'start-session' } : { kind: 'app', sessionId: o.host.id };
}

export type AppPanelState =
  | { kind: 'starting' }
  | { kind: 'error'; message: string }
  /** The list answered without this app (installed after the instance was prepared, or turned off). */
  | { kind: 'missing' }
  | { kind: 'ready' };

/** What an app tab opened by default view shows while the host's app list is on its way. */
export function appPanelState(o: { hostStarting: boolean; listStatus: 'pending' | 'error' | 'success'; listError?: string; fetching: boolean; listed: boolean }): AppPanelState {
  if (o.listed) return { kind: 'ready' };
  if (o.listStatus === 'error' && !o.fetching) return { kind: 'error', message: o.listError ?? '插件列表加载失败' };
  if (o.listStatus === 'pending' || o.fetching || o.hostStarting) return { kind: 'starting' };
  return { kind: 'missing' };
}
