// Spec 051: the DSH-compatible client host inside a plugin frame (sandbox="allow-scripts": an opaque origin, no
// cookies, no storage, `connect-src 'none'`). It provides what a DSH plugin's browser module uses — the module loader
// (`window.__ModuleLoader__.load({ id, factory })`), the module table (React 18.3.1 as in DSH 0.2.2), slots, the right
// sidebar's tab registry and controller, locale, `ctx.effect` / `ctx.inject` — and turns the module's `fetch` of
// relative URLs into postMessage requests the workbench forwards to the plugin's own Host routes. Built separately
// (vite.frame.config.ts) into an IIFE; never loaded in Guling's own origin.
import * as React from 'react';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as JsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import themeCss from './dsh-theme.css?raw';
import type { FrameToParent, FrameView, GuideTile, PanelEntry, ParentToFrame } from './protocol.ts';

type Disposer = () => void;
type Comp = React.ComponentType<Record<string, unknown>>;
interface SlotReg { name: string; opts: Record<string, unknown>; Component: Comp }
interface TabDef { id: string; kind: string; title?: (a: string) => string; guide?: { id: string; order?: number; title: () => string; description?: () => string; icon?: Comp }[] }

const post = (m: FrameToParent, transfer: Transferable[] = []) => window.parent.postMessage(m, '*', transfer);

// ── Storage: an opaque origin has none; plugins that use it get an in-memory store (never persisted) ──
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(String(k)) ?? null,
    setItem: (k: string, v: string) => void m.set(String(k), String(v)),
    removeItem: (k: string) => void m.delete(String(k)),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}
for (const name of ['localStorage', 'sessionStorage']) {
  try {
    Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
  } catch {
    // keep the browser's (throwing) accessor
  }
}

// ── fetch: relative URLs go to the plugin's Host routes through the workbench; anything else fails like a network error ──
const own = new URL(location.href).origin;
const pending = new Map<number, { resolve: (r: Response) => void; reject: (e: unknown) => void }>();
let seq = 0;
window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.origin !== own) throw new TypeError('Failed to fetch');
  const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.arrayBuffer();
  const headers: Record<string, string> = {};
  for (const h of ['content-type', 'accept']) {
    const v = req.headers.get(h);
    if (v !== null) headers[h] = v;
  }
  const id = ++seq;
  return new Promise<Response>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    post({ t: 'fetch', id, method: req.method, path: url.pathname + url.search, headers, body }, body === null ? [] : [body]);
    req.signal.addEventListener('abort', () => {
      pending.delete(id);
      reject(new DOMException('aborted', 'AbortError'));
    });
  });
};

// ── Security review M2: no peer-to-peer or prefetch channel out of the frame (CSP connect-src does not govern WebRTC) ──
for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate']) {
  try {
    Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false });
  } catch {
    // already absent
  }
}

// ── Module table (DSH's baseline modules this host provides) ──
const MODULES: Record<string, unknown> = { react: React, 'react/jsx-runtime': JsxRuntime, 'react-dom': ReactDOM, 'react-dom/client': ReactDOMClient };
const requireModule = (name: string): unknown => {
  if (Object.hasOwn(MODULES, name)) return MODULES[name];
  throw new Error(`古灵暂不提供模块 "${name}"（只提供 react、react/jsx-runtime、react-dom、react-dom/client）`);
};
const registrations: { id: string; factory: (req: typeof requireModule) => unknown }[] = [];
(window as unknown as { __ModuleLoader__: unknown }).__ModuleLoader__ = {
  load(reg: { id: string; factory: (req: typeof requireModule) => unknown }) {
    if (reg !== null && typeof reg === 'object' && typeof reg.id === 'string' && typeof reg.factory === 'function') registrations.push(reg);
  },
};

// ── Registries the plugin writes through its context ──
const slots: SlotReg[] = [];
const tabDefs: TabDef[] = [];
const dictionaries = new Map<string, Record<string, Record<string, string>>>();
const disposers: Disposer[] = [];
let view: FrameView | null = null;

const remove = <T,>(list: T[], item: T): Disposer => () => {
  const i = list.indexOf(item);
  if (i !== -1) list.splice(i, 1);
};
const call = (f: unknown): string | undefined => {
  try {
    const v = typeof f === 'function' ? (f as () => unknown)() : f;
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
};
function translate(ns: string | undefined, key: string, vars?: Record<string, unknown>): string {
  const d = ns === undefined ? undefined : dictionaries.get(ns);
  const raw = d?.zh?.[key] ?? d?.en?.[key] ?? key;
  return vars === undefined ? raw : raw.replace(/\{(\w+)\}/g, (m, k: string) => (vars[k] === undefined ? m : String(vars[k])));
}
const locale = {
  current: 'zh',
  locale: 'zh',
  register(ns: string, a: unknown, b?: unknown): Disposer {
    // register(ns, { zh, en, … }) or register(ns, 'zh', dict)
    const prev = dictionaries.get(ns) ?? {};
    const next = typeof a === 'string' ? { ...prev, [a]: b as Record<string, string> } : { ...prev, ...(a as Record<string, Record<string, string>>) };
    dictionaries.set(ns, next);
    return () => dictionaries.delete(ns);
  },
  bind: (ns: string) => (key: string, vars?: Record<string, unknown>) => translate(ns, key, vars),
  resolveText: (t: unknown): string => (typeof t === 'string' ? t : t !== null && typeof t === 'object' ? String((t as Record<string, unknown>).zh ?? (t as Record<string, unknown>).en ?? '') : ''),
  addLanguage: (): Disposer => () => undefined,
};

function openTab(kind: string, options?: { params?: unknown }) {
  post({ t: 'open-tab', kind, ...(options?.params === undefined ? {} : { params: JSON.parse(JSON.stringify(options.params)) as unknown }) });
}
const unsupported = (what: string) => () => {
  throw new Error(`古灵暂不支持 ${what}`);
};

function makeContext(): Record<string, unknown> {
  const ctx: Record<string, unknown> = {};
  const services: Record<string, unknown> = {
    slots: {
      inject(_name: string, cb: () => unknown): Disposer {
        const d = cb();
        return typeof d === 'function' ? (d as Disposer) : () => undefined;
      },
      register(opts: Record<string, unknown>, Component: Comp): Disposer {
        const reg = { name: String(opts?.name ?? ''), opts: opts ?? {}, Component };
        slots.push(reg);
        return remove(slots, reg);
      },
    },
    sidebarRightTabs: {
      register(def: TabDef): Disposer {
        tabDefs.push(def);
        return remove(tabDefs, def);
      },
      candidates: () => [],
    },
    sidebarRight: {
      openTab,
      openResource: unsupported('打开资源（openResource）'),
      isExpanded: () => true,
      toggleExpanded: () => undefined,
      active: () => undefined,
      close: () => undefined,
      hide: () => undefined,
      focus: () => undefined,
    },
    locale,
    reflect: { provide: () => () => undefined },
    logger: { debug: console.debug, info: console.info, warn: console.warn, error: console.error },
  };
  Object.assign(ctx, services, {
    root: ctx,
    get: (name: string) => services[name],
    effect(fn: () => unknown): Disposer {
      const r = fn();
      let d: Disposer = () => undefined;
      if (typeof r === 'function') d = r as Disposer;
      else if (r !== null && typeof r === 'object' && typeof (r as Iterator<unknown>).next === 'function') {
        const list: Disposer[] = [];
        for (let step = (r as Iterator<unknown>).next(); !step.done; step = (r as Iterator<unknown>).next()) if (typeof step.value === 'function') list.push(step.value as Disposer);
        d = () => list.toReversed().forEach((x) => x());
      }
      disposers.push(d);
      return d;
    },
    on: (): Disposer => () => undefined,
    emit: () => undefined,
    inject(deps: unknown, fn: (c: unknown) => unknown): Disposer {
      const names = Array.isArray(deps) ? (deps as string[]) : [];
      if (!names.every((n) => n in services)) return () => undefined;
      const r = fn(ctx);
      return typeof r === 'function' ? (r as Disposer) : () => undefined;
    },
    plugin(p: unknown) {
      activate(p);
    },
    remote: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : unsupported(`ctx.remote（${String(k)}）`)) }),
  });
  return ctx;
}

function activate(exports: unknown): void {
  const e = exports as Record<string, unknown> | ((...a: unknown[]) => unknown) | null;
  if (e === null || e === undefined) throw new Error('插件模块没有导出');
  const def = (e as Record<string, unknown>).default;
  const plugin = (def !== undefined && (typeof def === 'function' || typeof (def as Record<string, unknown>).apply === 'function') ? def : e) as Record<string, unknown> & ((...a: unknown[]) => unknown);
  const inject = plugin.inject as unknown;
  const required = Array.isArray(inject) ? inject : inject !== null && typeof inject === 'object' && Array.isArray((inject as { required?: unknown }).required) ? ((inject as { required: string[] }).required) : [];
  const ctx = makeContext();
  const missing = (required as string[]).filter((n) => typeof n === 'string' && !(n in ctx));
  if (missing.length > 0) throw new Error(`插件需要古灵尚未提供的服务：${missing.join('、')}`);
  if (typeof plugin.apply === 'function') void (plugin.apply as (c: unknown, cfg: unknown) => unknown)(ctx, {});
  else if (typeof plugin === 'function') {
    if (/^class\b/.test(Function.prototype.toString.call(plugin))) new (plugin as unknown as new (c: unknown, cfg: unknown) => unknown)(ctx, {});
    else void plugin(ctx, {});
  } else throw new Error('插件模块没有 apply');
}

const iconMarkup = (Icon: unknown): string | undefined => {
  if (typeof Icon !== 'function' && (Icon === null || typeof Icon !== 'object')) return undefined;
  try {
    const raw = renderToStaticMarkup(React.createElement(Icon as Comp, { size: 20 }));
    // An <img> renders SVG only with its namespace; currentColor has no context there, so it falls back to the theme's text.
    const s = raw.startsWith('<svg') && !/^<svg[^>]*\sxmlns=/.test(raw) ? raw.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg" color="#3d4451"') : raw;
    return s.startsWith('<svg') && s.length <= 20_000 ? s : undefined;
  } catch {
    return undefined;
  }
};

function report(): void {
  const guide: GuideTile[] = [];
  for (const d of tabDefs) {
    for (const g of d.guide ?? []) {
      const title = call(g.title);
      if (title === undefined) continue;
      const description = call(g.description);
      const iconSvg = iconMarkup(g.icon);
      guide.push({ defId: String(d.id), kind: String(d.kind), entryId: String(g.id), order: typeof g.order === 'number' ? g.order : 0, title, ...(description ? { description } : {}), ...(iconSvg ? { iconSvg } : {}) });
    }
  }
  const panels: PanelEntry[] = [];
  for (const s of slots.filter((x) => x.name === 'sidebar.panellist')) {
    const label = call(s.opts.label) ?? call(s.opts.title) ?? String(s.opts.id ?? '');
    const iconSvg = iconMarkup(s.Component);
    panels.push({ id: String(s.opts.id ?? ''), label, order: typeof s.opts.order === 'number' ? s.opts.order : 0, ...(iconSvg ? { iconSvg } : {}) });
  }
  post({ t: 'registered', guide, panels });
}

class Boundary extends React.Component<{ children: React.ReactNode }, { error?: string }> {
  override state: { error?: string } = {};
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  override render() {
    return this.state.error === undefined ? this.props.children : React.createElement('div', { className: 'gl-frame-error' }, `插件界面出错：${this.state.error}`);
  }
}

function render(): void {
  if (view === null) return;
  let Body: Comp | undefined;
  let reg: SlotReg | undefined;
  let tabInfo: unknown;
  if (view.slot === 'tab') {
    const kind = view.kind;
    const def = tabDefs.find((d) => d.kind === kind);
    reg = def === undefined ? undefined : slots.find((s) => s.name === 'sidebar.right.pane.tab' && (s.opts.key === def.id || s.opts.id === def.id));
    const controller = new AbortController();
    const actions = { openTab, openResource: unsupported('打开资源（openResource）'), close: () => undefined, bindCommands: () => () => undefined, replace: openTab };
    tabInfo = { sidebar: { expanded: true, fullscreen: false }, panel: { id: 'guling', isFloating: false }, tab: { id: `tab:${kind}`, kind, address: `guling-plugin-app://${kind}`, title: call(() => def?.title?.(kind)) ?? kind, visible: true, navigation: { params: view.params, revision: 1 }, signal: controller.signal, actions } };
  } else {
    const id = view.id;
    reg = slots.find((s) => s.name === 'main' && (s.opts.key === id || s.opts.id === id));
  }
  Body = reg?.Component;
  const root = ReactDOMClient.createRoot(document.getElementById('root')!);
  if (Body === undefined) {
    root.render(React.createElement('div', { className: 'gl-frame-error' }, '插件没有为这个入口注册界面'));
    return;
  }
  const ns = typeof reg?.opts.locale === 'string' ? reg.opts.locale : undefined;
  const props = { useTabInfo: () => tabInfo, t: (k: string, v?: Record<string, unknown>) => translate(ns, k, v), actions: (tabInfo as { tab?: { actions?: unknown } } | undefined)?.tab?.actions };
  root.render(React.createElement(Boundary, null, React.createElement(Body, props)));
}

window.addEventListener('message', (ev: MessageEvent) => {
  if (ev.source !== window.parent) return;
  const m = ev.data as ParentToFrame;
  if (m === null || typeof m !== 'object') return;
  if (m.t === 'fetch-result') {
    const p = pending.get(m.id);
    if (p === undefined) return;
    pending.delete(m.id);
    if (!m.ok) return p.reject(new TypeError(m.error || 'Failed to fetch'));
    const nullBody = m.status === 204 || m.status === 205 || m.status === 304;
    p.resolve(new Response(nullBody ? null : m.body, { status: m.status, headers: m.headers }));
    return;
  }
  if (m.t === 'init' && registrations.length === 0 && typeof m.source === 'string') {
    view = m.view;
    try {
      // The plugin's module text, executed only inside this opaque-origin sandbox (CSP 'unsafe-eval' only on /plugin-frame/).
      // oxlint-disable-next-line no-eval
      (0, eval)(`${m.source}\n//# sourceURL=plugin://${encodeURIComponent(m.appId)}/client.js`);
      const reg = registrations.find((r) => r.id === m.appId) ?? registrations[0];
      if (reg === undefined) throw new Error('界面模块没有经 __ModuleLoader__.load 注册');
      const mod = { exports: {} as unknown };
      const out = (reg.factory as (req: unknown, module: unknown, exports: unknown) => unknown)(requireModule, mod, mod.exports);
      activate(out ?? mod.exports);
    } catch (error) {
      post({ t: 'failed', message: error instanceof Error ? error.message : String(error) });
      return;
    }
    // Let async `apply` bodies and microtask registrations settle before reporting and rendering.
    setTimeout(() => {
      report();
      render();
    }, 0);
  }
});

const style = document.createElement('style');
style.textContent = `${themeCss}
html, body { margin: 0; padding: 0; font-family: var(--dsw-font-family); color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); }
#root { padding: 12px 14px; }
.gl-frame-error { color: var(--dsw-alias-state-error-primary); font-size: 13px; padding: 8px 0; }`;
document.head.appendChild(style);
post({ t: 'ready' });
