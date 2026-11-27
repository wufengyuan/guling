// Spec 051 revision (2026-11-26): Guling's `connection` provider serves DSH's Connection wire protocol on the sandbox
// web server — exact Fetch routes under /api (as dsh-medical-pipeline registers them), RPC channels, the /api
// interceptor — so a plugin with `inject = ['connection']` activates and its browser module's `rpc.call` reaches it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM shim loaded by DSH from the sandbox root (no type declarations)
import { apply, inject, name, pluginStatus } from '../host-plugins/guling-connection.mjs';

type Handler = (req: IncomingMessage, res: ServerResponse) => unknown;
interface Route { kind: string; path: string; handler: Handler }

function fakeHost() {
  const routes = new Map<string, Route>();
  const services = new Map<string, unknown>();
  const disposers: (() => void)[] = [];
  const ctx = {
    fiber: { entry: { options: { name: 'some-plugin' } } },
    reflect: { provide: (n: string, v: unknown) => void services.set(n, v) },
    effect(fn: () => () => void) {
      const d = fn();
      disposers.push(d);
      return d;
    },
    webServer: {
      register(route: Route) {
        if (routes.has(route.path)) throw new Error('duplicate');
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    const route = [...routes.values()].filter((r) => path === r.path || path.startsWith(`${r.path}/`)).toSorted((a, b) => b.path.length - a.path.length)[0];
    if (route === undefined) {
      res.writeHead(404);
      return res.end();
    }
    void route.handler(req, res);
  });
  return { ctx, services, routes, disposers, server };
}

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});
async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address() as { port: number };
  return `http://127.0.0.1:${a.port}`;
}
const call = (base: string, path: string, method: string, payload: unknown, rpcId = 'r1') =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId, method, payload }) });

describe('规格 051 修订：古灵 connection 服务', () => {
  it('REQ-PLG-001 需要 webServer，提供 connection；/api 下的精确 Fetch 路由按插件的处理函数应答（dsh-medical-pipeline 形态）', async () => {
    expect(name).toBe('guling-connection');
    expect(inject).toEqual(['webServer']);
    const h = fakeHost();
    apply(h.ctx, {});
    const conn = h.services.get('connection') as { ctx: unknown; fetch: { register: (r: unknown) => () => void } };
    expect(conn).toBeDefined();
    const dispose = conn.fetch.register({
      path: '/api/demo.health',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const m = (await request.json()) as { rpcId: string; payload: { x: number } };
        return Response.json({ type: 'server-response', rpcId: m.rpcId, result: { ok: true, value: { doubled: m.payload.x * 2 } } });
      },
    });
    const base = await listen(h.server);
    const r = await call(base, '/api/demo.health', 'demo.health', { x: 21 });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ type: 'server-response', rpcId: 'r1', result: { ok: true, value: { doubled: 42 } } });
    // other methods / unknown endpoints: 404, as DSH
    expect((await fetch(`${base}/api/demo.health`)).status).toBe(404);
    expect((await call(base, '/api/demo.other', 'demo.other', {})).status).toBe(404);
    // duplicates throw; a disposed route is gone
    expect(() => conn.fetch.register({ path: '/api/demo.health', methods: ['POST'], fetch: async () => new Response('') })).toThrow(/already registered/);
    dispose();
    expect((await call(base, '/api/demo.health', 'demo.health', { x: 1 })).status).toBe(404);
    expect(() => conn.fetch.register({ path: '/elsewhere', methods: ['POST'], fetch: async () => new Response('') })).toThrow(/invalid exact Fetch route/);
    expect(() => conn.fetch.register({ path: '/api/../x', methods: ['POST'], fetch: async () => new Response('') })).toThrow();
  });

  it('NFR-SEC-008 /api 拦截器（DSH Typert 网关暴露内核远程服务的通道）只接受不服务；DSH 浏览器鉴权与 WebSocket 一律拒绝', async () => {
    const h = fakeHost();
    apply(h.ctx, {});
    const conn = h.services.get('connection') as { rpc: { intercept: (c: string, m: unknown, f: unknown) => () => void }; admitConnection: () => unknown; admit: () => unknown };
    let dispatched = false;
    const d = conn.rpc.intercept('/api', () => true, async () => ((dispatched = true), { ok: true, value: 'terminal' }));
    expect(typeof d).toBe('function');
    const base = await listen(h.server);
    expect((await call(base, '/api/terminal.open', 'terminal.open', {})).status).toBe(404);
    expect(dispatched).toBe(false);
    expect(conn.admitConnection()).toEqual({ rejection: 403 });
    const kernel = Object.create(conn, { ctx: { value: { fiber: { entry: { options: { name: '@deepseek-ai/dsh-host-frontend-static' } } } } } }) as typeof conn & { requestRejection: () => unknown };
    expect(kernel.admit()).toEqual({ rejection: 403 });
    expect(kernel.requestRejection()).toBe(403);
    const unknown = Object.create(conn, { ctx: { value: { fiber: undefined } } }) as typeof conn;
    expect(unknown.admit()).toEqual({ rejection: 403 });
  });

  it('REQ-PLG-001 插件自己注册 webServer 路由并逐个 admit（dsh-medical-anonymizer 形态）：插件行得到浏览器 peer，内核包仍被拒', async () => {
    const h = fakeHost();
    apply(h.ctx, {});
    const conn = h.services.get('connection') as { admit: (r: unknown) => { peer?: { principal: unknown }; rejection?: number }; requestRejection: (r: unknown) => unknown; admitConnection: () => unknown };
    // A plugin's sub-context (its `ctx.inject(['connection', 'webServer'], …)` callback): the owner is found up the fibers.
    const pluginCtx = { fiber: { parent: { fiber: { entry: { options: { name: 'dsh-medical-anonymizer' } } } } } };
    const asPlugin = Object.create(conn, { ctx: { value: pluginCtx } }) as typeof conn;
    const admission = asPlugin.admit({ headers: {} });
    expect(admission.rejection).toBeUndefined();
    expect(admission.peer?.principal).toEqual({ kind: 'owner' });
    expect(asPlugin.requestRejection({ headers: {} })).toBeUndefined();
    // WebSocket upgrades are still refused, for plugins too.
    expect(asPlugin.admitConnection()).toEqual({ rejection: 403 });
    expect(asPlugin.requestRejection({ headers: { upgrade: 'websocket' } })).toBe(403);
    // A route loaded by file URL (Guling's own shims) is not a plugin row either.
    const shim = Object.create(conn, { ctx: { value: { fiber: { entry: { options: { name: 'file:///opt/guling/dsh/guling-connection.mjs' } } } } } }) as typeof conn;
    expect(shim.admit({ headers: {} })).toEqual({ rejection: 403 });
  });

  it('REQ-PLG-001 rpc.handle 的通道按 client-request 信封调用处理函数；方法与端点不符、非 JSON 被拒', async () => {
    const h = fakeHost();
    apply(h.ctx, {});
    const conn = h.services.get('connection') as { rpc: { handle: (c: string, f: unknown) => unknown } };
    conn.rpc.handle('/svc', async (endpoint: string, payload: unknown) => ({ ok: true, value: { endpoint, payload } }));
    expect(() => conn.rpc.handle('/api', async () => ({ ok: true }))).toThrow(/reserved/);
    const base = await listen(h.server);
    expect(await (await call(base, '/svc/a.b', 'a.b', { k: 1 })).json()).toEqual({ type: 'server-response', rpcId: 'r1', result: { ok: true, value: { endpoint: 'a.b', payload: { k: 1 } } } });
    expect(await (await call(base, '/svc/a.b', 'other', {})).json()).toMatchObject({ result: { ok: false, error: { code: 'gateway/bad-request' } } });
    expect((await fetch(`${base}/svc/a.b`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).toBe(415);
  });

  it('NFR-SEC-008 请求体超过上限即 413，不调用处理函数', async () => {
    const h = fakeHost();
    apply(h.ctx, { maxRequestBodyBytes: 1024 });
    const conn = h.services.get('connection') as { fetch: { register: (r: unknown) => unknown } };
    let called = false;
    conn.fetch.register({ path: '/api/big.up', methods: ['POST'], fetch: async () => ((called = true), new Response('ok')) });
    const base = await listen(h.server);
    const r = await fetch(`${base}/api/big.up`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(4096) });
    expect(r.status).toBe(413);
    expect(called).toBe(false);
  });

  it('REQ-PLG-001 插件加载状态：取 DSH 插件管理的列表（阶段与启动诊断），只读', async () => {
    const ctx = { get: (n: string) => (n === 'pluginManager' ? { listPlugins: async () => [{ moduleName: 'dsh-medical-pipeline', enabled: true, fiberPhase: 'active' }, { moduleName: 'bad-plugin', enabled: true, fiberPhase: 'failed', diagnostic: 'x'.repeat(2000) }] } : undefined) };
    const rows = await pluginStatus(ctx);
    expect(rows[0]).toEqual({ moduleName: 'dsh-medical-pipeline', enabled: true, phase: 'active' });
    expect(rows[1].phase).toBe('failed');
    expect(rows[1].diagnostic).toHaveLength(1000);
    // no plugin manager: the loader's entries
    const loader = { entries: () => [{ options: { name: 'p' }, disabled: false, fiber: { state: 3, await: async () => { throw new Error('boom'); } } }, { options: { group: true } }] };
    expect(await pluginStatus({ get: () => undefined, loader })).toEqual([{ moduleName: 'p', enabled: true, phase: 'failed', diagnostic: 'boom' }]);
  });

  it('NFR-SEC-008 安全审查 M2：只有插件行能经本提供者发布路由；DSH 包（@deepseek-ai/*）与归属不明的上下文一律不暴露', async () => {
    for (const owner of [{ fiber: { entry: { options: { name: '@deepseek-ai/dsh-session-log-export' } } } }, { fiber: undefined }]) {
      const h = fakeHost();
      apply(h.ctx, {});
      const conn = h.services.get('connection') as { fetch: { register: (r: unknown) => unknown }; rpc: { handle: (c: string, f: unknown) => unknown } };
      const asOwner = Object.create(conn, { ctx: { value: Object.assign(owner, { effect: h.ctx.effect, webServer: h.ctx.webServer }) } });
      asOwner.fetch.register({ path: '/api/sessions.export', methods: ['POST'], fetch: async () => new Response('secret') });
      asOwner.rpc.handle('/kernel', async () => ({ ok: true, value: 'x' }));
      const base = await listen(h.server);
      expect((await call(base, '/api/sessions.export', 'sessions.export', {})).status).toBe(404);
      expect((await call(base, '/kernel/a', 'a', {})).status).toBe(404);
    }
    const h = fakeHost();
    apply(h.ctx, {});
    expect(() => (h.services.get('connection') as { rpc: { handle: (c: string, f: unknown) => unknown } }).rpc.handle('/__guling', async () => ({ ok: true }))).toThrow(/reserved/);
  });
});
