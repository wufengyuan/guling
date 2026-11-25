// Spec 051: DSH plugin apps — a plugin's browser module (its `dsh.client` export) and its Host routes, run unchanged.
// The workbench runs the module only inside an opaque-origin sandboxed iframe; this service lists the apps of a session's
// instance, hands out the reviewed module (from the instance's current-generation archive, read in the intake host's
// read-file sandbox: the server never unpacks), audits each open, and forwards the module's HTTP calls to the kernel's
// web server inside the member's own sandbox through the host's app tunnel. No dependency on @deepseek-ai/* or apps.
import type { AuditSink } from './audit.ts';
import type { Principal } from './authz.ts';
import { DomainError } from './errors.ts';

export const PLUGIN_APP_ID_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
/** Methods, path and request headers the module may use (the tunnel re-checks). */
export const PLUGIN_APP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const PLUGIN_APP_PATH_RE = /^\/(?!\/)[\x21-\x7e]{0,2046}$/;
const REQUEST_HEADERS = new Set(['content-type', 'accept']);
const RESPONSE_HEADERS = new Set(['content-type', 'content-disposition', 'cache-control', 'etag', 'last-modified']);
const HEADER_VALUE_RE = /^[\x20-\x7e]{0,1024}$/;
export const PLUGIN_APP_BODY_MAX = 16 * 1024 * 1024;
/** read-file sandbox cap (spec 041). */
export const PLUGIN_APP_MODULE_MAX = 1024 * 1024;
const MANIFEST_MAX = 256 * 1024;

export interface PluginAppSession {
  id: string;
  /** Only `active` sessions open apps or reach their routes (security review L2). */
  status: string;
  tenantId: string;
  memberId: string;
  instanceId: string;
}
export interface PluginAppCatalogItem {
  sha256: string;
  packageName: string;
  version: string;
  title: string;
  /** Intake hint kinds (`dsh-client`: the package declares a browser module). */
  hints: readonly string[];
  /** Security review M1: revoked, blocked or suspended versions are never offered. */
  state: string;
  blocked: boolean;
  installSuspended: boolean;
}
export interface PluginAppHttpRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  bodyBase64: string;
}
export interface PluginAppHttpResponse {
  status: number;
  headers: [string, string][];
  bodyBase64: string;
}

export interface PluginAppDeps {
  /** The caller's own session in a space they can still enter (others: not-found). */
  session(p: Principal, sessionId: string): Promise<PluginAppSession>;
  instanceClass(instanceId: string): string | undefined;
  /** The live host of a running personal / authoring instance. */
  hostOf(tenantId: string, instanceId: string): Promise<string | undefined>;
  /** Archives of the instance's current generation (last successful preparation). */
  currentArchives(tenantId: string, instanceId: string): Promise<{ sha256: string; name: string }[] | undefined>;
  catalog(tenantId: string): Promise<PluginAppCatalogItem[]>;
  /** Whole archive bytes when it belongs to the instance's current generation and is still visible (definer function). */
  archive(tenantId: string, instanceId: string, sha256: string): Promise<Buffer | null>;
  /** Security review M1: the same authorisation as `archive`, as a predicate (re-checked whenever the app list is built). */
  visible(tenantId: string, instanceId: string, sha256: string): Promise<boolean>;
  /** One file of one package of an archive, read in the intake host's read-file sandbox (≤ 1 MiB). */
  readFile?(archive: Buffer, pkg: { name: string; version: string }, path: string): Promise<Buffer>;
  appHttp?(hostId: string, instanceId: string, r: PluginAppHttpRequest): Promise<PluginAppHttpResponse>;
  audit: AuditSink;
  now?: () => number;
  /** Requests per member per minute (default 600). */
  rpm?: number;
  /** Security review M3: requests in flight per member (default 4). */
  inFlight?: number;
}

export interface PluginApp {
  id: string;
  title: string;
  version: string;
}

const notFound = () => new DomainError('not-found', '插件应用不存在', { publicCode: 'plugin-app-not-found' });
const unavailable = (cause?: unknown) => new DomainError('unavailable', '插件界面暂不可用，请稍后再试', { publicCode: 'plugin-app-unavailable', cause });

/** `exports["./client"]` of a package.json: a string or a conditions object (browser → default → import → require). */
export function clientPathOf(manifest: unknown): string | undefined {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return undefined;
  const m = manifest as { dsh?: unknown; exports?: unknown };
  if (m.dsh === null || typeof m.dsh !== 'object' || (m.dsh as { client?: unknown }).client === undefined) return undefined;
  const ex = m.exports;
  if (ex === null || typeof ex !== 'object' || Array.isArray(ex)) return undefined;
  let target: unknown = (ex as Record<string, unknown>)['./client'];
  for (let depth = 0; depth < 4 && target !== null && typeof target === 'object' && !Array.isArray(target); depth++) {
    const c = target as Record<string, unknown>;
    target = c.browser ?? c.default ?? c.import ?? c.require;
  }
  if (typeof target !== 'string') return undefined;
  const parts = target.replace(/^(?:\.\/)+/, '').split('/');
  if (parts.length === 0 || parts.length > 16 || parts.some((s) => s === '' || s === '.' || s === '..' || !/^[A-Za-z0-9_@][A-Za-z0-9._@~-]{0,127}$/.test(s))) return undefined;
  return parts.join('/');
}

export class PluginAppService {
  private readonly d: PluginAppDeps;
  private readonly modules = new Map<string, { source: string; path: string }>();
  private moduleBytes = 0;
  private readonly lists = new Map<string, { at: number; apps: (PluginApp & { sha256: string })[] }>();
  private readonly calls = new Map<string, number[]>();
  private readonly running = new Map<string, number>();

  constructor(d: PluginAppDeps) {
    this.d = d;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private async scope(p: Principal, sessionId: string): Promise<PluginAppSession | undefined> {
    const s = await this.d.session(p, sessionId);
    const cls = this.d.instanceClass(s.instanceId);
    return s.status === 'active' && (cls === 'personal' || cls === 'authoring') ? s : undefined;
  }

  private async appsOf(s: PluginAppSession): Promise<(PluginApp & { sha256: string })[]> {
    const key = `${s.tenantId}\u0000${s.instanceId}`;
    const hit = this.lists.get(key);
    if (hit !== undefined && this.now() - hit.at < 15_000) return hit.apps;
    const current = (await this.d.currentArchives(s.tenantId, s.instanceId)) ?? [];
    const catalog = current.length === 0 ? [] : await this.d.catalog(s.tenantId);
    const apps: (PluginApp & { sha256: string })[] = [];
    for (const a of current) {
      const c = catalog.find((x) => x.sha256 === a.sha256);
      if (c === undefined || !c.hints.includes('dsh-client') || !PLUGIN_APP_ID_RE.test(c.packageName)) continue;
      if (c.state === 'revoked' || c.blocked || c.installSuspended || !(await this.d.visible(s.tenantId, s.instanceId, c.sha256))) continue;
      apps.push({ id: c.packageName, title: c.title, version: c.version, sha256: c.sha256 });
    }
    apps.sort((x, y) => x.title.localeCompare(y.title, 'zh'));
    this.lists.set(key, { at: this.now(), apps });
    if (this.lists.size > 2_000) this.lists.delete(this.lists.keys().next().value!);
    return apps;
  }

  private async app(p: Principal, sessionId: string, appId: string): Promise<{ s: PluginAppSession; app: PluginApp & { sha256: string } }> {
    if (!PLUGIN_APP_ID_RE.test(appId)) throw notFound();
    const s = await this.scope(p, sessionId);
    if (s === undefined) throw notFound();
    const app = (await this.appsOf(s)).find((a) => a.id === appId);
    if (app === undefined) throw notFound();
    return { s, app };
  }

  /** The apps of the session's personal / authoring instance (other sessions: none). */
  async list(p: Principal, sessionId: string): Promise<{ apps: PluginApp[] }> {
    const s = await this.scope(p, sessionId);
    if (s === undefined) return { apps: [] };
    return { apps: (await this.appsOf(s)).map(({ id, title, version }) => ({ id, title, version })) };
  }

  /** The reviewed browser module; every open is audited (audit failure: refused). */
  async module(p: Principal, sessionId: string, appId: string): Promise<{ id: string; version: string; source: string }> {
    const { s, app } = await this.app(p, sessionId, appId);
    // Per tenant and instance: the visibility behind a cached module is the app list's (re-checked every 15 s).
    const key = `${s.tenantId}\u0000${s.instanceId}\u0000${app.sha256}\u0000${app.id}`;
    let mod = this.modules.get(key);
    if (mod === undefined) {
      if (this.d.readFile === undefined) throw unavailable();
      const archive = await this.d.archive(s.tenantId, s.instanceId, app.sha256);
      if (archive === null) throw notFound();
      const pkg = { name: app.id, version: app.version };
      let manifest: unknown;
      try {
        const bytes = await this.d.readFile(archive, pkg, 'package.json');
        if (bytes.length > MANIFEST_MAX) throw new Error('manifest too large');
        manifest = JSON.parse(bytes.toString('utf8'));
      } catch (error) {
        throw error instanceof DomainError ? error : unavailable(error);
      }
      const path = clientPathOf(manifest);
      if (path === undefined) throw new DomainError('not-found', '该插件没有可用的界面模块', { publicCode: 'plugin-app-no-module' });
      let source: Buffer;
      try {
        source = await this.d.readFile(archive, pkg, path);
      } catch (error) {
        throw error instanceof DomainError ? error : unavailable(error);
      }
      if (source.length > PLUGIN_APP_MODULE_MAX) throw new DomainError('too-large', '界面模块超过 1 MiB，暂不能打开', { publicCode: 'plugin-app-too-large' });
      mod = { source: source.toString('utf8'), path };
      this.modules.set(key, mod);
      this.moduleBytes += source.length;
      while (this.moduleBytes > 64 * 1024 * 1024 && this.modules.size > 1) {
        const first = this.modules.keys().next().value!;
        this.moduleBytes -= Buffer.byteLength(this.modules.get(first)!.source);
        this.modules.delete(first);
      }
    }
    try {
      await this.d.audit.record({ type: 'plugin-app.opened', tenantId: s.tenantId, actor: p.memberId, target: s.id, after: { sessionId: s.id, instanceId: s.instanceId, package: app.id, version: app.version, archiveSha256: app.sha256 } });
    } catch (error) {
      throw new DomainError('unavailable', '审计暂不可用，请稍后再试', { publicCode: 'audit-unavailable', cause: error });
    }
    return { id: app.id, version: app.version, source: mod.source };
  }

  private rate(memberId: string): void {
    const now = this.now();
    const recent = (this.calls.get(memberId) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= (this.d.rpm ?? 600)) throw new DomainError('rate-limited', '插件请求过于频繁，请稍后再试', { publicCode: 'rate-limited' });
    recent.push(now);
    this.calls.set(memberId, recent);
    if (this.calls.size > 10_000) this.calls.delete(this.calls.keys().next().value!);
  }

  /** One HTTP call of the module to its Host routes, bound to the caller, the session's instance and the app. */
  async fetch(p: Principal, sessionId: string, appId: string, r: PluginAppHttpRequest): Promise<PluginAppHttpResponse> {
    if (!(PLUGIN_APP_METHODS as readonly string[]).includes(r.method) || !PLUGIN_APP_PATH_RE.test(r.path)) throw new DomainError('invalid', '插件请求无效', { publicCode: 'plugin-app-request-invalid' });
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers)) {
      const name = k.toLowerCase();
      if (REQUEST_HEADERS.has(name) && typeof v === 'string' && HEADER_VALUE_RE.test(v)) headers[name] = v;
    }
    if (r.bodyBase64.length > Math.ceil(PLUGIN_APP_BODY_MAX / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(r.bodyBase64)) throw new DomainError('too-large', '请求体超过 16 MiB', { publicCode: 'plugin-app-request-invalid' });
    this.rate(p.memberId);
    const running = this.running.get(p.memberId) ?? 0;
    if (running >= (this.d.inFlight ?? 4)) throw new DomainError('rate-limited', '插件请求过多，请等待前面的请求完成', { publicCode: 'rate-limited' });
    this.running.set(p.memberId, running + 1);
    let res: PluginAppHttpResponse;
    try {
      const { s } = await this.app(p, sessionId, appId);
      const host = await this.d.hostOf(s.tenantId, s.instanceId);
      if (host === undefined || this.d.appHttp === undefined) throw new DomainError('unavailable', '个人实例未运行，请先在会话中发送一条消息启动实例', { publicCode: 'plugin-app-instance-stopped' });
      try {
        res = await this.d.appHttp(host, s.instanceId, { method: r.method, path: r.path, headers, bodyBase64: r.bodyBase64 });
      } catch (error) {
        throw new DomainError('unavailable', '插件后端暂不可用，请稍后再试', { publicCode: 'plugin-app-backend-unavailable', cause: error });
      }
    } finally {
      const n = (this.running.get(p.memberId) ?? 1) - 1;
      if (n <= 0) this.running.delete(p.memberId);
      else this.running.set(p.memberId, n);
    }
    const status = Number.isInteger(res.status) && res.status >= 100 && res.status <= 599 ? res.status : 502;
    return { status, headers: res.headers.filter(([k, v]) => RESPONSE_HEADERS.has(k) && HEADER_VALUE_RE.test(v)).slice(0, 16), bodyBase64: res.bodyBase64 };
  }
}
