// HTTPS API of the data runner (docs/04-api/openapi/data-plugin-runner.yaml; spec 044 design 4.1). TLS 1.3 with client
// certificates; control paths need the identity `server` plus the control key, the call paths the identity `data-plane`
// plus a one-time call token (`typ: data-call`, `aud` = install, the pinned tenant, the sandbox key, `jti` used once).
// Responses never carry tool arguments, results beyond the call answer itself, error texts or credentials.
import { timingSafeEqual } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { createServer, type Server, type ServerOptions } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';
import { TokenError, type ServiceTokenSigner } from '@guling/crypto';
import { dataPlugins } from '@guling/core';
import { InstallError, type Installer } from './install.ts';
import type { InterfaceView } from './interfaces.ts';
import { BridgeError, SandboxError, SUPPORTED_TRANSPORTS, type SandboxManager, type SandboxSpec } from './sandboxes.ts';

export const CALL_BODY_LIMIT = 64 * 1024;
export const CONTROL_BODY_LIMIT = 64 * 1024;
const CALL_TYP = 'data-call';

export interface DataApiDeps {
  runnerId: string;
  tenantId: string;
  bootNonce: string;
  sandboxStatus: () => 'gvisor' | 'unavailable' | 'pending';
  controlKey: Buffer;
  verifier: ServiceTokenSigner;
  installer: Installer;
  sandboxes: SandboxManager;
  interfaces: () => InterfaceView;
  resolve?: (hostname: string) => Promise<{ a: string[]; aaaa: string[]; error?: 'resolve-failed' | 'timeout' }>;
  /** Client certificate identity of a request (SAN DNS / CN); tests inject it. */
  identityOf?: (req: IncomingMessage) => string | undefined;
  recycle: () => void;
  log: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

const MESSAGES: Record<string, string> = {
  unauthorized: '未认证', forbidden: '无权访问', 'not-found': '对象不存在', invalid: '请求无效', 'archive-mismatch': '归档杂凑不符', 'archive-too-large': '归档过大',
  'install-failed': '安装失败', 'install-timeout': '安装超时', 'lockfile-mismatch': '锁文件与归档不一致', busy: '运行器繁忙', 'launch-invalid': '启动定义无效', 'pins-invalid': '钉住地址无效',
  'not-installed': '归档未安装', 'sandbox-exists': '沙箱已存在且参数不同', capacity: '沙箱数量已达上限', 'credential-unavailable': '凭据暂不可用', 'start-failed': '沙箱启动失败',
  'sandbox-not-ready': '沙箱未就绪', 'credential-leak': '工具暂不可用', 'call-timeout': '调用超时', 'result-too-large': '结果过大', 'hostname-invalid': '主机名不合法', 'not-ready': '运行器未就绪',
};
const send = (res: ServerResponse, status: number, body?: unknown) => {
  if (body === undefined) return void res.writeHead(status).end();
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
};
const fail = (res: ServerResponse, status: number, code: string) => send(res, status, { code, message: MESSAGES[code] ?? '请求失败' });

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('too-large');
    chunks.push(c as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'), (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v));
}

/** Identity of a verified client certificate: SAN DNS names, else the subject CN. */
export function certificateIdentity(req: IncomingMessage): string | undefined {
  const socket = req.socket as TLSSocket;
  if (typeof socket.getPeerCertificate !== 'function' || socket.authorized !== true) return undefined;
  const cert = socket.getPeerCertificate();
  const sans = (cert.subjectaltname ?? '').split(',').map((s) => s.trim()).filter((s) => s.startsWith('DNS:')).map((s) => s.slice(4));
  for (const id of ['server', 'data-plane']) if (sans.includes(id)) return id;
  const cn = cert.subject?.CN;
  return typeof cn === 'string' ? cn : undefined;
}

/** A missing record set is an empty answer; anything else rejects. */
const answer = (fn: () => Promise<string[]>) => fn().catch((e: { code?: string }) => (e.code === 'ENODATA' || e.code === 'ENOTFOUND' ? [] : Promise.reject(e)));

/** DNS-only resolution (design 4.7): resolve4 / resolve6 with a 5 s budget; never getaddrinfo. */
export function dnsResolver(servers?: string[]): (hostname: string) => Promise<{ a: string[]; aaaa: string[]; error?: 'resolve-failed' | 'timeout' }> {
  return async (hostname) => {
    const r = new Resolver({ timeout: 2500, tries: 2 });
    if (servers !== undefined && servers.length > 0) r.setServers(servers);
    try {
      const [a, aaaa] = await Promise.all([answer(() => r.resolve4(hostname)), answer(() => r.resolve6(hostname))]);
      return { a: a.slice(0, 32), aaaa: aaaa.slice(0, 32) };
    } catch (e) {
      return { a: [], aaaa: [], error: (e as { code?: string }).code === 'ETIMEOUT' ? 'timeout' : 'resolve-failed' };
    }
  };
}

export class DataApi {
  private readonly d: DataApiDeps;
  /**
   * jti → expiry (ms); each token only once. In memory (security re-review 4): after a runner restart a token not yet
   * expired (≤ 60 s) could be replayed once more — and only over mTLS with the data plane's client certificate.
   */
  private readonly seen = new Map<string, number>();

  constructor(d: DataApiDeps) {
    this.d = d;
  }

  private controlOk(req: IncomingMessage): boolean {
    const id = (this.d.identityOf ?? certificateIdentity)(req);
    if (id !== 'server') return false;
    const h = req.headers.authorization;
    const given = Buffer.from(typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : '');
    return given.length === this.d.controlKey.length && timingSafeEqual(given, this.d.controlKey);
  }

  /** 401 / 403 / ok for a call path. */
  private callAuth(req: IncomingMessage, key: string): number {
    const id = (this.d.identityOf ?? certificateIdentity)(req);
    if (id !== 'data-plane') return 401;
    const install = this.d.sandboxes.installOf(key);
    if (install === undefined) return 404;
    const h = req.headers.authorization;
    const token = typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7) : '';
    let claims: Record<string, unknown>;
    try {
      claims = this.d.verifier.verify(token, { aud: install, sub: 'data-plane', typ: CALL_TYP });
    } catch (e) {
      return e instanceof TokenError && e.code === 'audience' ? 403 : 401;
    }
    if (claims.iss !== 'guling-data-plane') return 401;
    if (claims.tenantId !== this.d.tenantId || claims.sandboxKey !== key) return 403;
    const jti = claims.jti;
    const now = (this.d.now ?? Date.now)();
    for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
    if (typeof jti !== 'string' || jti.length < 16 || jti.length > 128 || this.seen.has(jti)) return 401;
    this.seen.set(jti, (claims.exp as number) * 1000 + 60_000);
    return 200;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://runner');
    const path = url.pathname;
    if (url.search !== '') return fail(res, 404, 'not-found');
    if (path === '/healthz' && req.method === 'GET') return send(res, (this.d.identityOf ?? certificateIdentity)(req) === undefined ? 401 : 200, { ok: true });
    const sb = /^\/v1\/sandboxes\/(sb-[a-z2-7]{20})(\/pins|\/tools|\/tools-live|\/call)?$/.exec(path);
    // Call paths (data plane, one-time token).
    if (sb && (sb[2] === '/call' || sb[2] === '/tools-live')) {
      const key = sb[1]!;
      const auth = this.callAuth(req, key);
      if (auth !== 200) return fail(res, auth, auth === 401 ? 'unauthorized' : auth === 404 ? 'not-found' : 'forbidden');
      try {
        if (sb[2] === '/tools-live' && req.method === 'GET') return send(res, 200, await this.d.sandboxes.tools(key));
        if (sb[2] === '/call' && req.method === 'POST') {
          let body: { tool?: unknown; arguments?: unknown; claims?: unknown };
          try {
            body = (await readJson(req, CALL_BODY_LIMIT)) as typeof body;
          } catch {
            return fail(res, 400, 'invalid');
          }
          if (body === null || typeof body !== 'object' || typeof body.tool !== 'string' || !dataPlugins.TOOL_NAME.test(body.tool) || body.arguments === null || typeof body.arguments !== 'object' || Array.isArray(body.arguments) || (body.claims !== undefined && (typeof body.claims !== 'string' || body.claims.length > 4096))) return fail(res, 400, 'invalid');
          const r = await this.d.sandboxes.call(key, body.tool, body.arguments as Record<string, unknown>, body.claims as string | undefined);
          return send(res, 200, r);
        }
        return fail(res, 405, 'invalid');
      } catch (e) {
        return this.sandboxFailure(res, e);
      }
    }
    if (!this.controlOk(req)) return fail(res, 401, 'unauthorized');
    try {
      if (path === '/v1/state' && req.method === 'GET') {
        const i = this.d.interfaces();
        return send(res, 200, { runnerId: this.d.runnerId, tenantId: this.d.tenantId, bootNonce: this.d.bootNonce, sandbox: this.d.sandboxStatus(), interfaceAddresses: i.addresses, controlSubnets: i.controlSubnets, transports: SUPPORTED_TRANSPORTS, sandboxes: this.d.sandboxes.views() });
      }
      if (path === '/v1/resolve' && req.method === 'POST') {
        const body = (await readJson(req, 1024)) as { hostname?: unknown };
        if (typeof body?.hostname !== 'string' || !dataPlugins.validHostname(body.hostname)) return fail(res, 400, 'hostname-invalid');
        return send(res, 200, await (this.d.resolve ?? dnsResolver())(body.hostname));
      }
      if (path === '/v1/recycle' && req.method === 'POST') {
        send(res, 202);
        this.d.recycle();
        return;
      }
      const inst = /^\/v1\/installs\/([0-9a-f]{64})$/.exec(path);
      if (inst && req.method === 'PUT') {
        if (this.d.sandboxStatus() !== 'gvisor') return fail(res, 503, 'not-ready');
        return send(res, 200, await this.d.installer.install(inst[1]!, req));
      }
      if (sb && sb[2] === undefined && req.method === 'PUT') {
        if (this.d.sandboxStatus() !== 'gvisor') return fail(res, 503, 'not-ready');
        let spec: SandboxSpec;
        try {
          spec = (await readJson(req, CONTROL_BODY_LIMIT)) as SandboxSpec;
        } catch {
          return fail(res, 400, 'invalid');
        }
        return send(res, 200, await this.d.sandboxes.put(sb[1]!, spec));
      }
      if (sb && sb[2] === undefined && req.method === 'DELETE') {
        await this.d.sandboxes.stop(sb[1]!);
        return send(res, 204);
      }
      if (sb && sb[2] === '/pins' && req.method === 'PUT') {
        const body = (await readJson(req, CONTROL_BODY_LIMIT)) as { sources?: unknown };
        if (!Array.isArray(body?.sources)) return fail(res, 400, 'invalid');
        this.d.sandboxes.setPins(sb[1]!, body.sources as { index: number; pins: string[] }[]);
        return send(res, 204);
      }
      if (sb && sb[2] === '/tools' && req.method === 'GET') return send(res, 200, await this.d.sandboxes.tools(sb[1]!));
      return fail(res, 404, 'not-found');
    } catch (e) {
      if (e instanceof InstallError) return fail(res, e.code === 'archive-mismatch' ? 400 : e.code === 'archive-too-large' ? 413 : e.code === 'busy' ? 429 : 422, e.code);
      return this.sandboxFailure(res, e);
    }
  }

  private sandboxFailure(res: ServerResponse, e: unknown): void {
    if (e instanceof SandboxError) {
      const status: Record<string, number> = { 'launch-invalid': 400, 'pins-invalid': 400, 'tenant-mismatch': 403, 'not-found': 404, 'not-installed': 409, 'sandbox-exists': 409, 'sandbox-not-ready': 409, capacity: 429, 'start-failed': 422, 'credential-unavailable': 503 };
      return fail(res, status[e.code] ?? 500, e.code === 'tenant-mismatch' ? 'forbidden' : e.code);
    }
    if (e instanceof BridgeError) {
      const status: Record<string, number> = { 'credential-leak': 502, 'call-timeout': 504, 'result-too-large': 413, busy: 429, 'sandbox-not-ready': 409, 'bad-output': 502 };
      return fail(res, status[e.code] ?? 502, e.code === 'bad-output' ? 'sandbox-not-ready' : e.code);
    }
    this.d.log('data.api-error', { error: e instanceof Error ? e.name : 'unknown' });
    return fail(res, 500, 'invalid');
  }
}

/** The HTTPS server; `listen(host, port)` binds only the control network address (security M6). */
export function createDataApiServer(api: DataApi, tls: ServerOptions): Server {
  return createServer({ ...tls, minVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: true }, (req, res) => void api.handle(req, res));
}
