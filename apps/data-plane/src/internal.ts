// Internal listener (app network only, ADR-0018): health and the execution of approved writes, called by the
// server with an internal service token whose jti may be used once (spec 010 AC6).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DomainError, type ToolBusService } from '@guling/core';
import type { ServiceTokenSigner, VerifiedClaims } from '@guling/crypto';
import type { Listening } from './mcp.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXECUTE = /^\/internal\/v1\/writes\/([0-9a-f-]{36})\/execute$/;

const send = (res: ServerResponse, status: number, body?: unknown) => {
  if (body === undefined) res.writeHead(status).end();
  else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 16 * 1024) throw new Error('body too large');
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

export async function listenInternal(deps: { bus: ToolBusService; verifier: ServiceTokenSigner; log?: (e: Record<string, unknown>) => void }, port: number, host: string): Promise<Listening> {
  const ids = new OneTimeIds();
  const log = deps.log ?? (() => undefined);
  const http: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://dp').pathname;
      if (req.method === 'GET' && path === '/healthz') return send(res, 200, { ok: true });
      const match = EXECUTE.exec(path);
      if (match === null || req.method !== 'POST') return send(res, 404, { code: 'not-found', message: '接口不存在' });
      const header = req.headers.authorization;
      let claims: VerifiedClaims;
      try {
        claims = deps.verifier.verify(header?.startsWith('Bearer ') ? header.slice(7) : '', { aud: 'guling-data-plane', sub: 'guling-server', typ: 'internal' });
        // Bound to one approval: an intercepted token cannot be redirected to another to-do (R17 defence in depth).
        if (claims.approvalId !== match[1]) throw new Error('approval mismatch');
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
