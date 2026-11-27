// Guling's `connection` service for DSH plugins in personal and authoring sandboxes (spec 051 revision 2026-11-26).
//
// DSH plugins register their browser-facing operations on the Host `connection` service (`ctx.connection.fetch.register`
// exact routes under `/api/`, `ctx.connection.rpc.handle` channels) and their browser module calls them with
// `ctx.connection.rpc.call('/api', '<endpoint>', payload)`. DSH's own provider (`@deepseek-ai/dsh-client-connection`)
// authenticates every request with the `dsh web` launch token and a signed cookie, which Guling never uses (CLAUDE.md:
// no DSH instance token). Inside a Guling sandbox the only way to the loopback web server is Guling's app tunnel, which
// the server opens only for the session's own member after its checks (spec 051); so this provider serves the same
// wire protocol (the unary `client-request` / `server-response` envelope) on the same `webServer` without a second
// authentication, and is loaded only by the personal / authoring layers next to `guling-plugin-webserver`.
//
// Plain ESM with Node built-ins only (it is loaded by absolute file URL from the sandbox root, outside any package
// scope): the service follows cordis' Service contract through its global symbols instead of importing cordis.
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

export const name = 'guling-connection';
export const inject = ['webServer'];

const TRACKER = Symbol.for('cordis.tracker');
const API_PATH = '/api';
const CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/;
const ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/;
/** Same ceiling as the app tunnel (spec 051): a larger body never reaches the sandbox anyway. */
export const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

export function endpointFromPath(channel, pathname) {
  if (!pathname.startsWith(`${channel}/`)) return undefined;
  const endpoint = pathname.slice(channel.length + 1);
  if (endpoint.split('/').some((s) => s === '' || s === '.' || s === '..' || !ENDPOINT_SEGMENT_PATTERN.test(s))) return undefined;
  return endpoint;
}

class BodyTooLarge extends Error {}

async function readBody(req, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw new BodyTooLarge('request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function toRequest(req, body, signal) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) for (const item of typeof v === 'string' ? [v] : v ?? []) headers.append(k, item);
  const init = { method: req.method, headers, signal };
  if (req.method !== 'GET' && req.method !== 'HEAD' && body !== undefined) Object.assign(init, { body, duplex: 'half' });
  return new Request(url, init);
}

async function writeResponse(req, res, response) {
  const headers = {};
  for (const [k, v] of response.headers) headers[k] = k in headers ? `${headers[k]}, ${v}` : v;
  res.writeHead(response.status, headers);
  if (req.method === 'HEAD' || response.body === null) return void res.end();
  for await (const chunk of response.body) res.write(chunk);
  res.end();
}

function plain(res, status, text) {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

/** The response envelope of DSH's Connection (attachments travel as multipart parts, as there). */
export function fullResponse(rpcId, result) {
  if (result === null || typeof result !== 'object' || (result.ok !== true && result.ok !== false)) return Response.json({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'gateway/internal', message: 'invalid handler result', details: {} } } });
  if (!result.ok) return Response.json({ type: 'server-response', rpcId, result });
  const { attachments, ...success } = result;
  const body = { type: 'server-response', rpcId, result: success };
  if (attachments === undefined || attachments.length === 0) return Response.json(body);
  const parts = new FormData();
  const meta = attachments.map((a, i) => {
    parts.set(`bytes-${i}`, new Blob([new Uint8Array(a.bytes)]));
    return { path: [...a.path], codec: 'bytes', part: `bytes-${i}` };
  });
  parts.set('metadata', JSON.stringify({ ...body, attachments: meta }));
  return new Response(parts);
}

/** One unary RPC exchange on `channel` (POST, JSON `client-request` envelope whose method equals the endpoint). */
export async function rpcExchange(request, channel, handler, peer) {
  const endpoint = endpointFromPath(channel, new URL(request.url).pathname);
  if (request.method !== 'POST' || endpoint === undefined) return new Response('not found', { status: 404 });
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return new Response('content type must be application/json', { status: 415 });
  let message;
  try {
    message = await request.json();
  } catch {
    return new Response('body is not JSON', { status: 400 });
  }
  const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request';
  if (message === null || typeof message !== 'object' || message.type !== 'client-request' || typeof message.rpcId !== 'string' || typeof message.method !== 'string') {
    return fullResponse(rpcId, { ok: false, error: { code: 'gateway/bad-request', message: 'invalid client-request message', details: { issues: [] } } });
  }
  if (message.method !== endpoint) return fullResponse(rpcId, { ok: false, error: { code: 'gateway/bad-request', message: `method ${JSON.stringify(message.method)} does not match endpoint ${JSON.stringify(endpoint)}`, details: { issues: [] } } });
  try {
    return fullResponse(rpcId, await handler(endpoint, message.payload, request.signal, peer));
  } catch {
    return new Response('handler failure', { status: 500 });
  }
}

/**
 * The package of the loader row a context belongs to (walking up from sub-fibers such as `ctx.inject` callbacks), or
 * undefined when none is found. Security review M2: only plugin rows may publish routes through this provider —
 * a DSH package (`@deepseek-ai/*`, e.g. session-log export, the Web UI, workspace files) or an unknown owner never does.
 */
export function ownerModule(ctx) {
  let c = ctx;
  for (let i = 0; i < 64 && c !== undefined && c !== null; i++) {
    const module = c.fiber?.entry?.options?.name;
    if (typeof module === 'string') return module;
    c = c.fiber?.parent;
  }
  return undefined;
}
const mayPublish = (owner) => {
  const m = ownerModule(owner);
  return typeof m === 'string' && !m.startsWith('@deepseek-ai/') && !m.startsWith('file:');
};

export class GulingConnection {
  constructor(ctx, options = {}) {
    this.ctx = ctx;
    /** The providing context (with `webServer`); `this.ctx` read through the service is the caller's context. */
    this.home = ctx;
    this.maxBody = options.maxRequestBodyBytes ?? MAX_REQUEST_BODY_BYTES;
    this.fetchRoutes = new Map();
    this.browserPeer = { id: randomUUID(), principal: { kind: 'owner' }, ctx };
    // cordis Service contract: `ctx.connection.ctx` is the reading plugin's context, so registrations are owned by it.
    Object.defineProperty(this, TRACKER, { value: { associate: 'connection', property: 'ctx' } });
    ctx.reflect.provide('connection', this);
  }

  get fetch() {
    const owner = this.ctx;
    return { register: (route) => this.registerFetchRoute(owner, route) };
  }

  get rpc() {
    const owner = this.ctx;
    return {
      handle: (channel, handler) => this.registerChannel(owner, channel, handler),
      intercept: (channel, matches, handler) => this.registerInterceptor(owner, channel, matches, handler),
    };
  }

  createPeer(options = {}) {
    return { id: randomUUID(), principal: options.principal ?? { kind: 'owner' }, ...(options.interactions ? { interactions: options.interactions } : {}), ctx: this.ctx };
  }

  registerFetchRoute(owner, route) {
    if (endpointFromPath(API_PATH, route?.path ?? '') === undefined) throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route?.path)}`);
    if (!Array.isArray(route.methods) || route.methods.length === 0) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} declares no methods`);
    if (new Set(route.methods).size !== route.methods.length) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} repeats a method`);
    if (typeof route.fetch !== 'function') throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} has no fetch handler`);
    const registered = { methods: new Set(route.methods), requestBody: route.requestBody === 'stream' ? 'stream' : 'buffered', fetch: route.fetch };
    if (!mayPublish(owner)) return owner.effect(() => () => undefined, `guling-connection: ${route.path} (kernel route, not exposed)`);
    return owner.effect(() => {
      if (this.fetchRoutes.has(route.path)) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`);
      this.fetchRoutes.set(route.path, registered);
      return () => {
        if (this.fetchRoutes.get(route.path) === registered) this.fetchRoutes.delete(route.path);
      };
    }, `guling-connection: ${route.path} Fetch route`);
  }

  registerChannel(owner, channel, handler) {
    if (!CHANNEL_PATTERN.test(channel) || channel === API_PATH || channel.startsWith('/__')) throw new Error(`connection: invalid or reserved RPC channel ${JSON.stringify(channel)}`);
    if (!mayPublish(owner)) return owner.effect(() => () => undefined, `guling-connection: ${channel} (kernel channel, not exposed)`);
    const route = { kind: 'prefix', path: channel, handler: (req, res) => this.serve(req, res, (request) => rpcExchange(request, channel, handler, this.browserPeer), 'buffered') };
    return owner.effect(() => this.home.webServer.register(route), `guling-connection: ${channel} rpc channel`);
  }

  /**
   * The `/api` interceptor is how DSH's Typert gateway (`typert-gateway`, a base row) exposes the kernel's remote services
   * — sessions, workspace files, terminals — to DSH's own Web UI. Guling never exposes them to a browser (a plugin frame
   * could otherwise drive the kernel), so the interceptor is accepted and ignored: Typert `ctx.remote` stays unsupported
   * (the plugin frame says so). Plugins' own Fetch routes and channels are unaffected.
   */
  registerInterceptor(owner, channel) {
    if (channel !== API_PATH) throw new Error(`connection: invalid shared RPC channel ${JSON.stringify(channel)}`);
    return owner.effect(() => () => undefined, `guling-connection: ${channel} rpc interceptor (not exposed)`);
  }

  /**
   * A plugin that registers its own `webServer` route and admits each request itself (`connection.admit(req)`, as
   * dsh-medical-anonymizer does) gets the browser peer, exactly as its `rpc.handle` channels are served: from a browser,
   * this loopback server is reachable only through Guling's app tunnel, opened for the session's own member after the
   * server's checks (spec 051). It does NOT tell a tunnel request from a sandbox-local one: every process in the sandbox
   * (the agent's local bash, MCP servers, plugin backends — the member's own trust domain, no network beyond the fixed
   * relays) reaches the same routes, as it already does for `rpc.handle` channels (security review 2026-11-27 M1, P1).
   * DSH packages (`@deepseek-ai/*`), Guling's `file:` shims and contexts of unknown owner are refused as before, so no
   * kernel route is opened this way. DSH's launch token, cookies and API peers are never offered; WebSocket upgrades
   * (`admitConnection`, and `requestRejection` of a request carrying `upgrade`) stay refused.
   */
  admit() {
    return mayPublish(this.ctx) ? { peer: this.browserPeer } : { rejection: 403 };
  }

  requestRejection(request) {
    return mayPublish(this.ctx) && request?.headers?.upgrade === undefined ? undefined : 403;
  }

  admitConnection() {
    return { rejection: 403 };
  }

  /** The shared `/api` prefix route: plugins' exact Fetch routes, else 404 (the Typert interceptor is never served). */
  handleApi(req, res) {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = this.fetchRoutes.get(pathname);
    if (route?.methods.has(req.method) === true) return this.serve(req, res, (request) => route.fetch(request), route.requestBody);
    return plain(res, 404, 'not found');
  }

  async serve(req, res, run, mode) {
    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.on('close', onClose);
    try {
      let body;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > this.maxBody) return plain(res, 413, 'request body too large');
        body = mode === 'stream' ? Readable.toWeb(req) : await readBody(req, this.maxBody);
      }
      await writeResponse(req, res, await run(toRequest(req, body, abort.signal)));
    } catch (error) {
      if (error instanceof BodyTooLarge) return plain(res, 413, 'request body too large');
      plain(res, 500, 'handler failure');
    } finally {
      res.off('close', onClose);
    }
  }
}

/** Exact loopback route through which Guling's server reads the instance's plugin load status (spec 051 revision, item 4). */
export const STATUS_PATH = '/__guling/plugin-status';
const FIBER_PHASES = ['pending', 'loading', 'active', 'failed', 'disposed'];

/**
 * The instance's own plugin list as DSH reports it to its plugin manager (`pluginManager.listPlugins()`: module name,
 * enabled, `fiberPhase`, startup `diagnostic`), else the loader's entries. Display only: Guling never acts on it.
 */
export async function pluginStatus(ctx) {
  const manager = ctx.get?.('pluginManager');
  let rows;
  if (manager !== undefined && typeof manager.listPlugins === 'function') {
    rows = (await manager.listPlugins()).map((e) => ({ moduleName: e.moduleName, enabled: e.enabled, phase: e.fiberPhase ?? null, diagnostic: e.diagnostic }));
  } else {
    rows = [];
    for (const entry of ctx.loader?.entries?.() ?? []) {
      if (entry.options?.group) continue;
      let diagnostic;
      const state = entry.fiber?.state;
      const phase = typeof state === 'number' ? (FIBER_PHASES[state] ?? null) : null;
      if (phase === 'failed') {
        try {
          await entry.fiber.await();
        } catch (error) {
          diagnostic = error instanceof Error ? error.message : String(error);
        }
      }
      rows.push({ moduleName: entry.options?.name, enabled: !entry.disabled, phase, diagnostic });
    }
  }
  return rows
    .filter((r) => typeof r.moduleName === 'string')
    .map((r) => ({ moduleName: r.moduleName.slice(0, 214), enabled: r.enabled === true, phase: typeof r.phase === 'string' ? r.phase : null, ...(typeof r.diagnostic === 'string' ? { diagnostic: r.diagnostic.slice(0, 1000) } : {}) }));
}

export function apply(ctx, config) {
  const connection = new GulingConnection(ctx, config ?? {});
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: API_PATH, handler: (req, res) => connection.handleApi(req, res) }), 'guling-connection: /api route');
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATUS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET') return plain(res, 405, 'method not allowed');
      try {
        const body = JSON.stringify({ plugins: await pluginStatus(ctx) });
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(body);
      } catch {
        plain(res, 500, 'status failure');
      }
    },
  }), 'guling-connection: plugin status route');
}
