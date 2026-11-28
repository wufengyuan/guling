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
import type { DockEntry, FrameToParent, FrameView, GuideTile, PanelEntry, ParentToFrame } from './protocol.ts';

type Disposer = () => void;
type Comp = React.ComponentType<Record<string, unknown>>;
interface SlotReg { name: string; opts: Record<string, unknown>; Component: Comp }
interface TabDef { id: string; kind: string; title?: (a: string) => string; guide?: { id: string; order?: number; title: () => string; description?: () => string; icon?: Comp }[] }

const post = (m: FrameToParent, transfer: Transferable[] = []) => window.parent.postMessage(m, '*', transfer);

/**
 * A DSH client API this host does not provide: the panel shows "此插件使用了古灵暂不支持的 DSH 接口：X" (reported once per
 * API to the workbench) and the call throws the same text, never failing silently.
 */
const reportedApis = new Set<string>();
const UNSUPPORTED_PREFIX = '此插件使用了古灵暂不支持的 DSH 接口：';
function unsupportedApi(api: string): never {
  if (!reportedApis.has(api)) {
    reportedApis.add(api);
    post({ t: 'unsupported', api });
  }
  throw new Error(`${UNSUPPORTED_PREFIX}${api}`);
}
const unsupported = (what: string) => (): never => unsupportedApi(what);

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

// ── crypto.randomUUID: only defined in secure contexts. On a plain-http deployment (http://<ip>:18180) unmodified DSH
// plugin client code that calls it would throw; provide an RFC 4122 v4 implementation over getRandomValues (available
// in every context), so plugins run unchanged. ──
if (typeof (crypto as { randomUUID?: unknown }).randomUUID !== 'function') {
  Object.defineProperty(crypto, 'randomUUID', {
    configurable: true,
    value: (): string => {
      const b = crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6]! & 0x0f) | 0x40;
      b[8] = (b[8]! & 0x3f) | 0x80;
      const h = Array.from(b, (x) => x.toString(16).padStart(2, '0'));
      return `${h.slice(0, 4).join('')}-${h.slice(4, 6).join('')}-${h.slice(6, 8).join('')}-${h.slice(8, 10).join('')}-${h.slice(10).join('')}`;
    },
  });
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

// ── ctx.connection (DSH's @deepseek-ai/dsh-client-connection, unary RPC): `rpc.call(channel, endpoint, payload)` posts the
// `client-request` envelope to `<channel>/<endpoint>` through the same bridged fetch, and validates the `server-response`
// envelope (JSON, or multipart with byte attachments) exactly as DSH's client does. The Host half is Guling's connection
// provider in the sandbox (packages/kernel-dsh/host-plugins/guling-connection.mjs). Streams and sockets are not bridged.
const RPC_CHANNEL = /^\/[A-Za-z0-9._~-]+$/;
const RPC_SEGMENT = /^[A-Za-z0-9_$.-]+$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
type RpcResult = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } };
function parseRpcEnvelope(v: unknown): { rpcId: string; result: RpcResult } {
  if (!isRecord(v) || v.type !== 'server-response' || typeof v.rpcId !== 'string') throw new TypeError('connection: invalid server-response envelope');
  const r = v.result;
  if (!isRecord(r)) throw new TypeError('connection: invalid server-response result');
  if (r.ok === true) return { rpcId: v.rpcId, result: { ok: true, value: r.value } };
  const e = r.error;
  if (r.ok !== false || !isRecord(e) || typeof e.code !== 'string' || typeof e.message !== 'string' || !isRecord(e.details)) throw new TypeError('connection: invalid server-response failure');
  return { rpcId: v.rpcId, result: { ok: false, error: { code: e.code, message: e.message, details: e.details } } };
}
async function parseRpcMultipart(response: Response): Promise<{ rpcId: string; result: RpcResult }> {
  const form = await response.formData();
  const meta = form.get('metadata');
  if (typeof meta !== 'string') throw new TypeError('connection: invalid binary response fields');
  const envelope = JSON.parse(meta) as Record<string, unknown>;
  const full = parseRpcEnvelope(envelope);
  if (!full.result.ok || !Array.isArray(envelope.attachments)) throw new TypeError('connection: invalid binary response result');
  const root: Record<string, unknown> = { value: full.result.value };
  for (const a of envelope.attachments as unknown[]) {
    if (!isRecord(a) || a.codec !== 'bytes' || typeof a.part !== 'string' || !Array.isArray(a.path)) throw new TypeError('connection: invalid binary response attachment');
    const data = form.get(a.part);
    if (!(data instanceof Blob)) throw new TypeError('connection: invalid binary response fields');
    let parent: Record<string, unknown> = root;
    let key: string | number = 'value';
    for (const seg of a.path as (string | number)[]) {
      const next = parent[key as string];
      if (typeof next !== 'object' || next === null || !Object.hasOwn(next, seg)) throw new TypeError('connection: invalid binary response path');
      parent = next as Record<string, unknown>;
      key = seg;
    }
    parent[key as string] = new Uint8Array(await data.arrayBuffer());
  }
  return { rpcId: full.rpcId, result: { ok: true, value: root.value } };
}
/**
 * An RPC correlation id. `crypto.randomUUID` exists only in secure contexts: on a plain-http deployment (the test server
 * http://<ip>:18180) every plugin backend call failed with "crypto.randomUUID is not a function"; `getRandomValues`
 * is available everywhere.
 */
function rpcIdOf(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
const connection = {
  isLoopback: false,
  interactions: undefined,
  generation: { getSnapshot: () => ({ id: 1, host: undefined }), subscribe: (): Disposer => () => undefined },
  state: { getSnapshot: () => 'connected', subscribe: (): Disposer => () => undefined },
  rpc: {
    async call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<RpcResult> {
      if (typeof channel !== 'string' || typeof endpoint !== 'string' || !RPC_CHANNEL.test(channel) || endpoint.split('/').some((x) => x === '' || x === '.' || x === '..' || !RPC_SEGMENT.test(x))) throw new Error(`connection: invalid RPC target ${JSON.stringify(`${channel}/${endpoint}`)}`);
      const rpcId = rpcIdOf();
      const response = await window.fetch(`${channel}/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }), ...(signal === undefined ? {} : { signal }) });
      if (!response.ok) throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${response.status}`);
      const multipart = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'multipart/form-data';
      const full = multipart ? await parseRpcMultipart(response) : parseRpcEnvelope(await response.json());
      signal?.throwIfAborted();
      if (full.rpcId !== rpcId) throw new Error(`rpcId mismatch for ${endpoint}: sent ${rpcId}, got ${full.rpcId}`);
      return full.result;
    },
    open: unsupported('ctx.connection.rpc.open（流式 RPC）'),
  },
  openWebSocket: unsupported('ctx.connection.openWebSocket（WebSocket）'),
  reconnect: () => undefined,
  registerGenerationSource: unsupported('ctx.connection.registerGenerationSource'),
  start: unsupported('ctx.connection.start'),
};

// ── Downloads and opened documents: the sandbox has no allow-downloads / allow-popups. A blob: or data: link with
// `download` (clicked by the user or by code) and `window.open(blob:)` hand the bytes to the workbench, which saves the
// file (`download`) or shows the document in a script-less frame (`open-document`). Other URLs are not opened. ──
const DOC_MAX = 32 * 1024 * 1024;
// connect-src 'none' also governs fetch(blob:), so the blobs behind the frame's object URLs are kept here instead.
const objectUrls = new Map<string, Blob>();
const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);
URL.createObjectURL = (obj: Blob | MediaSource): string => {
  const url = nativeCreateObjectURL(obj);
  if (obj instanceof Blob) objectUrls.set(url, obj);
  return url;
};
URL.revokeObjectURL = (url: string): void => {
  // A plugin often revokes right after `click()`; the hand-over has already captured the blob by then.
  setTimeout(() => objectUrls.delete(url), 60_000);
  nativeRevokeObjectURL(url);
};
function dataUrlBlob(href: string): Blob | undefined {
  const m = /^data:([^,]*?)(;base64)?,(.*)$/s.exec(href);
  if (m === null) return undefined;
  const raw = m[2] ? atob(decodeURIComponent(m[3]!)) : decodeURIComponent(m[3]!);
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0) & 0xff);
  return new Blob([bytes], { type: m[1] || 'text/plain' });
}
async function handOver(kind: 'download' | 'open-document', href: string, name: string): Promise<void> {
  const u = new URL(href, location.href);
  if (u.protocol !== 'blob:' && u.protocol !== 'data:') return void unsupportedApi(kind === 'download' ? `下载外部链接（${u.protocol}）` : `打开外部页面（${u.protocol}）`);
  const blob = u.protocol === 'blob:' ? objectUrls.get(u.href) : dataUrlBlob(u.href);
  if (blob === undefined) return void post({ t: 'failed', message: '文件已不可用，请重试' });
  if (blob.size > DOC_MAX) return void post({ t: 'failed', message: '文件超过 32 MiB，无法下载' });
  const body = await blob.arrayBuffer();
  post({ t: kind, name: name.slice(0, 200), mime: blob.type.slice(0, 100), body }, [body]);
}
const nativeAnchorClick = HTMLAnchorElement.prototype.click;
HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
  if (this.hasAttribute('download') && /^(blob|data):/.test(this.href)) return void handOver('download', this.href, this.getAttribute('download') || 'download');
  return nativeAnchorClick.call(this);
};
document.addEventListener('click', (ev) => {
  const a = (ev.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
  if (a === null || a === undefined) return;
  if (a.hasAttribute('download') && /^(blob|data):/.test(a.href)) {
    ev.preventDefault();
    void handOver('download', a.href, a.getAttribute('download') || 'download');
  }
}, true);
window.open = ((url?: string | URL) => {
  if (url !== undefined && /^(blob|data):/.test(String(url))) void handOver('open-document', String(url), 'document');
  else unsupportedApi('window.open（打开新窗口）');
  return null;
}) as typeof window.open;

// ── XMLHttpRequest over the same bridge (relative URLs to the plugin's Host routes only; no progress events). ──
class BridgedXHR extends EventTarget {
  static readonly UNSENT = 0;
  static readonly OPENED = 1;
  static readonly HEADERS_RECEIVED = 2;
  static readonly LOADING = 3;
  static readonly DONE = 4;
  readyState = 0;
  status = 0;
  statusText = '';
  responseType: XMLHttpRequestResponseType = '';
  response: unknown = null;
  responseText = '';
  responseURL = '';
  timeout = 0;
  withCredentials = false;
  upload = new EventTarget();
  onreadystatechange: ((e: Event) => void) | null = null;
  onload: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  onabort: ((e: Event) => void) | null = null;
  onloadend: ((e: Event) => void) | null = null;
  ontimeout: ((e: Event) => void) | null = null;
  private method = 'GET';
  private url = '';
  private headers: Record<string, string> = {};
  private resHeaders = new Headers();
  private ctl: AbortController | null = null;
  open(method: string, url: string | URL): void {
    this.method = method.toUpperCase();
    this.url = String(url);
    this.headers = {};
    this.setState(1);
  }
  setRequestHeader(k: string, v: string): void {
    this.headers[k.toLowerCase()] = v;
  }
  getResponseHeader(k: string): string | null {
    return this.resHeaders.get(k);
  }
  getAllResponseHeaders(): string {
    return [...this.resHeaders].map(([k, v]) => `${k}: ${v}\r\n`).join('');
  }
  overrideMimeType(): void {}
  abort(): void {
    this.ctl?.abort();
  }
  private setState(n: number): void {
    this.readyState = n;
    this.fire('readystatechange');
  }
  private fire(type: string): void {
    const e = new Event(type);
    this.dispatchEvent(e);
    const h = (this as unknown as Record<string, unknown>)[`on${type}`];
    if (typeof h === 'function') (h as (e: Event) => void).call(this, e);
  }
  send(body?: Document | XMLHttpRequestBodyInit | null): void {
    this.ctl = new AbortController();
    const timer = this.timeout > 0 ? setTimeout(() => this.ctl?.abort('timeout'), this.timeout) : undefined;
    window.fetch(this.url, { method: this.method, headers: this.headers, body: body === undefined || body === null || body instanceof Document ? null : body, signal: this.ctl.signal }).then(
      async (r) => {
        this.status = r.status;
        this.statusText = r.statusText;
        this.resHeaders = r.headers;
        this.responseURL = new URL(this.url, location.href).href;
        this.setState(2);
        const buf = await r.arrayBuffer();
        const text = new TextDecoder().decode(buf);
        this.responseText = this.responseType === '' || this.responseType === 'text' ? text : '';
        this.response = this.responseType === 'arraybuffer' ? buf : this.responseType === 'blob' ? new Blob([buf], { type: r.headers.get('content-type') ?? '' }) : this.responseType === 'json' ? (() => { try { return JSON.parse(text) as unknown; } catch { return null; } })() : text;
        this.setState(4);
        this.fire('load');
        this.fire('loadend');
      },
      () => {
        this.setState(4);
        this.fire(this.ctl?.signal.reason === 'timeout' ? 'timeout' : this.ctl?.signal.aborted ? 'abort' : 'error');
        this.fire('loadend');
      },
    ).finally(() => clearTimeout(timer));
  }
}
Object.defineProperty(window, 'XMLHttpRequest', { value: BridgedXHR, configurable: true, writable: true });

// ── EventSource: the bridge returns whole responses (no streaming through the tunnel), so a stream's events are
// delivered when its response completes, then the source reconnects after `retry` (default 3 s) like a browser would.
// Fine for short or polling-style streams; a stream that never ends only errors at the tunnel timeout. ──
class BridgedEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readonly url: string;
  readonly withCredentials = false;
  readyState = 0;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  private retry = 3000;
  private lastId = '';
  private ctl = new AbortController();
  constructor(url: string | URL) {
    super();
    this.url = new URL(String(url), location.href).href;
    void this.connect();
  }
  close(): void {
    this.readyState = 2;
    this.ctl.abort();
  }
  private emit(e: Event): void {
    this.dispatchEvent(e);
    const h = (this as unknown as Record<string, unknown>)[`on${e.type}`];
    if (typeof h === 'function') (h as (e: Event) => void).call(this, e);
  }
  private async connect(): Promise<void> {
    while (this.readyState !== 2) {
      try {
        const r = await window.fetch(this.url, { headers: { accept: 'text/event-stream', ...(this.lastId ? { 'last-event-id': this.lastId } : {}) }, signal: this.ctl.signal });
        if (!r.ok || !(r.headers.get('content-type') ?? '').startsWith('text/event-stream')) {
          this.readyState = 2;
          this.emit(new Event('error'));
          return;
        }
        this.readyState = 1;
        this.emit(new Event('open'));
        this.dispatchStream(await r.text());
      } catch {
        if (this.readyState === 2) return;
      }
      if (this.readyState === 2) return;
      this.readyState = 0;
      this.emit(new Event('error'));
      await new Promise((res) => setTimeout(res, this.retry));
    }
  }
  private dispatchStream(text: string): void {
    for (const block of text.split(/\r\n\r\n|\n\n|\r\r/)) {
      let type = 'message';
      const data: string[] = [];
      for (const line of block.split(/\r\n|\n|\r/)) {
        if (line === '' || line.startsWith(':')) continue;
        const i = line.indexOf(':');
        const field = i === -1 ? line : line.slice(0, i);
        const value = i === -1 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'event') type = value;
        else if (field === 'data') data.push(value);
        else if (field === 'id') this.lastId = value;
        else if (field === 'retry' && /^\d+$/.test(value)) this.retry = Math.max(1000, Number(value));
      }
      if (data.length > 0 && this.readyState !== 2) this.emit(new MessageEvent(type, { data: data.join('\n'), lastEventId: this.lastId, origin: new URL(this.url).origin }));
    }
  }
}
Object.defineProperty(window, 'EventSource', { value: BridgedEventSource, configurable: true, writable: true });
Object.defineProperty(window, 'WebSocket', { value: function WebSocket() { unsupportedApi('WebSocket'); }, configurable: true, writable: true });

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
// DSH LocaleRuntime.getLocale() snapshot: plugins pick their dictionary by `getLocale().active` (dsh-medical-anonymizer
// does), so without it they fall back to English. The workbench is Chinese-only and never switches locale.
const LOCALE_SNAPSHOT = Object.freeze({ active: 'zh', locales: Object.freeze([Object.freeze({ id: 'zh', label: '简体中文', fallback: 'en' }), Object.freeze({ id: 'en', label: 'English' })]), revision: 1 });
const locale = {
  current: 'zh',
  locale: 'zh',
  getLocale: () => LOCALE_SNAPSHOT,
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
    connection,
    reflect: { provide: () => () => undefined },
    logger: { debug: console.debug, info: console.info, warn: console.warn, error: console.error },
  };
  Object.assign(ctx, services, {
    root: ctx,
    get: (name: string) => services[name],
    effect(fn: () => unknown): Disposer {
      const r = fn();
      // oxlint-disable-next-line unicorn/consistent-function-scoping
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
    // Typert remote services (`@Remote` + `ctx.remote.$mount`) need DSH's API gateway and the Typert protocol (P1).
    remote: new Proxy({}, { get: (_t, k) => (k === 'then' || typeof k === 'symbol' ? undefined : unsupported(`ctx.remote（Typert 远程服务 ${String(k)}）`)) }),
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
  if (missing.length > 0) {
    for (const m of missing) post({ t: 'unsupported', api: `ctx.${String(m)}` });
    throw new Error(`${UNSUPPORTED_PREFIX}${missing.map((m) => `ctx.${String(m)}`).join('、')}`);
  }
  if (typeof plugin.apply === 'function') void (plugin.apply as (c: unknown, cfg: unknown) => unknown)(ctx, {});
  else if (typeof plugin === 'function') {
    // oxlint-disable-next-line no-new -- a class-style DSH plugin registers itself in its constructor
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
  // DSH Creator's decoration template: `conversation.composer.dock` (rendered by the workbench next to the composer).
  const docks: DockEntry[] = slots.filter((x) => x.name === 'conversation.composer.dock').map((x) => ({ id: String(x.opts.id ?? x.opts.key ?? ''), order: typeof x.opts.order === 'number' ? x.opts.order : 0 })).filter((d) => d.id !== '');
  // DSH's settings pages (`settings.section`, the slot contract of @deepseek-ai/dsh-client-ui-settings): opened by the
  // workbench as the plugin's settings tab. The navigation icon (`settings.section.icon`) has no seat there.
  const settings: PanelEntry[] = slots.filter((x) => x.name === 'settings.section').map((x) => ({ id: String(x.opts.id ?? ''), label: call(x.opts.label) ?? String(x.opts.id ?? ''), order: typeof x.opts.order === 'number' ? x.opts.order : 0 })).filter((x) => x.id !== '');
  post({ t: 'registered', guide, panels, ...(docks.length > 0 ? { docks } : {}), ...(settings.length > 0 ? { settings } : {}) });
  // Other slots a module registered are not hosted by Guling: say so once (the start page still lists the plugin).
  const hosted = new Set(['main', 'sidebar.panellist', 'sidebar.right.pane.tab', 'conversation.composer.dock', 'settings.section', 'settings.section.icon']);
  for (const x of slots) if (!hosted.has(x.name)) post({ t: 'unsupported', api: `界面槽位 ${x.name}` });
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
  } else if (view.slot === 'dock') {
    const id = view.id;
    reg = slots.find((s) => s.name === 'conversation.composer.dock' && (s.opts.id === id || s.opts.key === id));
    document.documentElement.classList.add('gl-dock');
    const el = document.getElementById('root')!;
    new ResizeObserver(() => post({ t: 'resize', w: el.scrollWidth, h: el.scrollHeight })).observe(el);
  } else if (view.slot === 'settings') {
    const id = view.id;
    reg = slots.find((s) => s.name === 'settings.section' && s.opts.id === id);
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
  // `close`: a settings section's one shell affordance (SettingsSectionOwnerProps); the tab stays open in Guling.
  const props = { useTabInfo: () => tabInfo, t: (k: string, v?: Record<string, unknown>) => translate(ns, k, v), actions: (tabInfo as { tab?: { actions?: unknown } } | undefined)?.tab?.actions, close: () => undefined };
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
html.gl-dock, html.gl-dock body { background: transparent; overflow: hidden; }
html.gl-dock #root { padding: 0; display: inline-block; }
.gl-frame-error { color: var(--dsw-alias-state-error-primary); font-size: 13px; padding: 8px 0; }`;
document.head.appendChild(style);
post({ t: 'ready' });
