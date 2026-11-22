// Internal listener (app network only, ADR-0018): health and the execution of approved writes, called by the
// server with an internal service token whose jti may be used once (spec 010 AC6).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DomainError, type ExecutorLedger, type ExecutorSealService, type ToolBusService } from '@guling/core';
import type { ServiceTokenSigner, VerifiedClaims } from '@guling/crypto';
import type { Listening } from './mcp.ts';
import type { PluginCatalog } from './plugin-catalog.ts';
import { handleReveal, REVEAL_PATH, type RevealRouteDeps } from './reveal-route.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXECUTE = /^\/internal\/v1\/writes\/([0-9a-f-]{36})\/execute$/;
const HANDLE_KEYS = /^\/internal\/v1\/tenants\/([0-9a-f-]{36})\/handle-keys$/;
const DATA_PROFILE = /^\/internal\/v1\/spaces\/([0-9a-f-]{36})\/data-profile$/;
const RUNNER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const EXECUTOR = /^\/internal\/v1\/executors\/([0-9a-f-]{36})\/(seal|ledger)$/;

const send = (res: ServerResponse, status: number, body?: unknown) => {
  if (body === undefined) res.writeHead(status).end();
  else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage, limit = 16 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** jti seen within the token lifetime (plus slack): a replayed token is refused. */
export class OneTimeIds {
  private readonly seen = new Map<string, number>();
  private readonly ttlMs: number;
  constructor(ttlMs = 120_000) {
    this.ttlMs = ttlMs;
  }
  use(jti: unknown, now = Date.now()): boolean {
    for (const [k, at] of this.seen) if (now - at > this.ttlMs) this.seen.delete(k);
    if (typeof jti !== 'string' || jti.length < 16 || this.seen.has(jti)) return false;
    this.seen.set(jti, now);
    return true;
  }
}

export interface HandleKeyCreator {
  /** Spec 020 AC3: the handles series' current version, creating version 1 when there is none (idempotent). */
  ensureCurrent(tenantId: string): Promise<{ version: number; created: boolean }>;
}

export async function listenInternal(
  deps: { bus: ToolBusService; verifier: ServiceTokenSigner; handleKeys?: HandleKeyCreator; log?: (e: Record<string, unknown>) => void; plugins?: PluginCatalog; reveal?: Omit<RevealRouteDeps, 'verifier' | 'log'>; executors?: { seal: Pick<ExecutorSealService, 'seal'>; ledger: Pick<ExecutorLedger, 'drop'> } },
  port: number,
  host: string,
): Promise<Listening> {
  const ids = new OneTimeIds();
  const log = deps.log ?? (() => undefined);
  const http: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://dp').pathname;
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
      // Spec 023: handle reveal (same listener as write execution; its own token kind, `act: handle-reveal`).
      if (path === REVEAL_PATH) {
        if (req.method !== 'POST' || deps.reveal === undefined) return send(res, 404, { code: 'not-found', message: '接口不存在' });
        return handleReveal(req, res, { ...deps.reveal, verifier: deps.verifier, log }, ids);
      }
      // Spec 039 design 8: whether a space involves patient data (the server asks only with executable content).
      const profile = DATA_PROFILE.exec(path);
      if (req.method === 'GET' && profile !== null) {
        const header = req.headers.authorization;
        let tenantId: string;
        try {
          const c = deps.verifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' });
          if (c.approvalId !== undefined || c.act !== undefined || !UUID.test(String(c.tenantId))) throw new Error('claims');
          tenantId = String(c.tenantId);
        } catch {
          log({ level: 'alert', event: 'internal.token-rejected', path: '/internal/v1/spaces/:spaceId/data-profile' });
          return send(res, 401, { code: 'unauthenticated', message: '未认证' });
        }
        if (!UUID.test(profile[1]!)) return send(res, 404, { code: 'not-found', message: '空间不存在' });
        try {
          return send(res, 200, await deps.bus.spaceDataProfile(tenantId, profile[1]!));
        } catch (error) {
          if (error instanceof DomainError && error.status === 404) return send(res, 404, { code: 'not-found', message: '空间不存在' });
          return send(res, 503, { code: 'unavailable', message: '服务暂不可用' });
        }
      }
      // Spec 024 AC9: sealing an executor's result and dropping its ledger (claims executorId + tenantId, one-time jti, no act).
      const exec = EXECUTOR.exec(path);
      if (exec !== null) {
        const [, executorId, op] = exec as unknown as [string, string, 'seal' | 'ledger'];
        if (deps.executors === undefined || (op === 'seal' && req.method !== 'POST') || (op === 'ledger' && req.method !== 'DELETE')) return send(res, 404, { code: 'not-found', message: '接口不存在' });
        let claims: VerifiedClaims;
        try {
          const header = req.headers.authorization;
          claims = deps.verifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' });
          if (claims.executorId !== executorId || claims.act !== undefined || claims.approvalId !== undefined || !UUID.test(executorId)) throw new Error('executor mismatch');
          if (!ids.use(claims.jti)) throw new Error('replayed');
        } catch {
          log({ level: 'alert', event: 'internal.token-rejected', path: `/internal/v1/executors/:executorId/${op}` });
          return send(res, 401, { code: 'unauthorized', message: '未认证' });
        }
        let body: { tenantId?: unknown; text?: unknown };
        try {
          body = (await readJson(req, 80 * 1024)) as { tenantId?: unknown; text?: unknown };
        } catch {
          return send(res, 400, { code: 'invalid', message: '请求体无效' });
        }
        const keysOk = op === 'seal' ? Object.keys(body).length === 2 && typeof body.text === 'string' && Buffer.byteLength(body.text, 'utf8') <= 65536 : Object.keys(body).length === 1;
        if (typeof body.tenantId !== 'string' || !UUID.test(body.tenantId) || !keysOk) return send(res, 400, { code: 'invalid', message: '请求参数无效' });
        if (claims.tenantId !== body.tenantId) return send(res, 401, { code: 'unauthorized', message: '未认证' });
        if (op === 'ledger') {
          deps.executors.ledger.drop(body.tenantId, executorId);
          return send(res, 204);
        }
        const outcome = await deps.executors.seal.seal(body.tenantId, executorId, body.text as string);
        return send(res, outcome.status === 'refused' && outcome.reason === 'not-found' ? 409 : 200, outcome);
      }
      const keys = HANDLE_KEYS.exec(path);
      if (keys !== null && req.method === 'POST' && deps.handleKeys !== undefined) {
        const tenantId = keys[1]!;
        try {
          const header = req.headers.authorization;
          const c = deps.verifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' });
          if (c.tenantId !== tenantId || c.approvalId !== undefined || c.act !== undefined) throw new Error('tenant mismatch');
          if (!ids.use(c.jti)) throw new Error('replayed');
        } catch {
          log({ level: 'alert', event: 'internal.token-rejected', path: '/internal/v1/tenants/:tenantId/handle-keys' });
          return send(res, 401, { code: 'unauthorized', message: '未认证' });
        }
        if (!UUID.test(tenantId)) return send(res, 400, { code: 'invalid', message: '请求参数无效' });
        try {
          const r = await deps.handleKeys.ensureCurrent(tenantId);
          return send(res, r.created ? 201 : 200, { version: r.version });
        } catch (error) {
          if (error instanceof DomainError && error.status === 403) return send(res, 404, { code: 'not-found', message: '租户不存在或已停用' });
          log({ level: 'alert', event: 'crypto.dek-create-failed', tenantId, purpose: 'handles', code: error instanceof DomainError ? error.publicCode : 'error' });
          return send(res, 503, { code: 'crypto-unavailable', message: '加密服务暂不可用，请稍后重试' });
        }
      }
      // Spec 038 design 5: the server's catalog refresh after a load, and the eviction it waits for before a recycle.
      if (req.method === 'POST' && (path === '/internal/plugins/refresh' || path === '/internal/plugins/evict')) {
        let runnerId: string;
        try {
          const header = req.headers.authorization;
          const c = deps.verifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' });
          if (c.act !== undefined || !ids.use(c.jti)) throw new Error('replayed');
          const body = (await readJson(req)) as { runnerId?: unknown };
          if (typeof body.runnerId !== 'string' || !RUNNER_ID.test(body.runnerId) || Object.keys(body).length !== 1 || c.runnerId !== body.runnerId) throw new Error('runner mismatch');
          runnerId = body.runnerId;
        } catch {
          log({ level: 'alert', event: 'internal.token-rejected', path });
          return send(res, 401, { code: 'unauthorized', message: '未认证' });
        }
        // Without a plugin catalog nothing can be served: eviction is trivially confirmed (review L1); refresh is 404.
        if (path === '/internal/plugins/evict') return send(res, 200, deps.plugins === undefined ? { evicted: true, aborted: 0 } : await deps.plugins.evict(runnerId));
        if (deps.plugins === undefined) return send(res, 404, { code: 'not-found', message: '插件功能未启用' });
        try {
          const r = await deps.plugins.refreshRunner(runnerId);
          if (r === undefined) return send(res, 404, { code: 'not-found', message: '该运行容器没有有效分配' });
          return send(res, 200, r);
        } catch {
          return send(res, 503, { code: 'plugin-runner-unavailable', message: '插件运行容器暂不可用' });
        }
      }
      const match = EXECUTE.exec(path);
      if (match === null || req.method !== 'POST') return send(res, 404, { code: 'not-found', message: '接口不存在' });
      const header = req.headers.authorization;
      let claims: VerifiedClaims;
      try {
        claims = deps.verifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' });
        // Bound to one approval: an intercepted token cannot be redirected to another to-do (R17 defence in depth).
        if (claims.approvalId !== match[1]) throw new Error('approval mismatch');
        // Spec 023: a token with `act` (e.g. a to-do reveal token, which carries an approvalId) never executes a write.
        if (claims.act !== undefined) throw new Error('act token');
        if (!ids.use(claims.jti)) throw new Error('replayed');
      } catch {
        log({ level: 'alert', event: 'internal.token-rejected', path });
        return send(res, 401, { code: 'unauthorized', message: '未认证' });
      }
      let body: { tenantId?: unknown };
      try {
        body = (await readJson(req)) as { tenantId?: unknown };
      } catch {
        return send(res, 400, { code: 'invalid', message: '请求体无效' });
      }
      const approvalId = match[1]!;
      if (!UUID.test(approvalId) || typeof body.tenantId !== 'string' || !UUID.test(body.tenantId) || Object.keys(body).length !== 1 || claims.tenantId !== body.tenantId) {
        return send(res, 400, { code: 'invalid', message: '请求参数无效' });
      }
      try {
        return send(res, 200, await deps.bus.executeWrite(body.tenantId, approvalId));
      } catch (error) {
        if (error instanceof DomainError && error.status === 409) return send(res, 409, { code: 'conflict', message: error.message });
        if (error instanceof DomainError && error.publicCode === 'crypto-unavailable') return send(res, 503, { code: 'crypto-unavailable', message: error.message });
        log({ level: 'alert', event: 'write.execute-failed', approvalId, error: String(error) });
        return send(res, 503, { code: 'unavailable', message: '服务暂不可用' });
      }
    })().catch(() => {
      if (!res.headersSent) send(res, 500, { code: 'internal', message: '内部错误' });
    });
  });
  await new Promise<void>((resolve) => http.listen(port, host, resolve));
  const actual = (http.address() as AddressInfo).port;
  return {
    url: `http://${host}:${actual}`,
    port: actual,
    close: () => new Promise<void>((resolve) => {
      http.closeAllConnections();
      http.close(() => resolve());
    }),
  };
}
