// Personal listener of the model gateway (spec 039 design 7, AC5): one HTTPS listener per personal network (kernel-p1,
// kernel-p2, …). TLS 1.3 with a required client certificate from the development CA (clientAuth EKU, SAN = a host of the
// manifest). Only `POST /v1/chat/completions` and `GET /v1/models`, compared with the raw request target. After the
// credential: the instance must be personal, and the relay stamp must verify (host = TLS SAN = instance row host,
// tenant, instance, method, raw target, body digest, time, shared nonce). Refusals are audited (`model.stamp-rejected`).
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { GatewayError, type AuditSink, type GatewayAuth, type ModelGatewayService } from '@guling/core';
import { clientHostOf, STAMP_HEADER, verifyStamp, type HostRegistry, type NonceStore } from '@guling/relay-stamp';
import { gatewayHandlers, parseCompletionBody, readRaw, sendGatewayError, type Backends, type Listening } from './http.ts';
import type { ListenerGuard } from './listener-class.ts';

export interface PersonalListenerOptions {
  host: string;
  port: number;
  tls: { ca: string; cert: string; key: string };
  /** Host ids of the manifest: the only client certificate SANs accepted. */
  hosts: ReadonlySet<string>;
  registry: HostRegistry;
  nonces: NonceStore;
  audit: AuditSink;
  guard: ListenerGuard;
  log: (e: Record<string, unknown>) => void;
  now?: () => number;
}

const stampError = (status: number, code: string) => new GatewayError(status, code, status === 503 ? '标注核对暂不可用' : '请求标注无效');

export async function listenPersonal(svc: ModelGatewayService, backends: Backends, o: PersonalListenerOptions): Promise<Listening> {
  const handlers = gatewayHandlers(svc, backends);
  const now = o.now ?? Date.now;
  const verify = async (req: IncomingMessage, auth: GatewayAuth, clientHost: string, body: Buffer) => {
    const header = req.headers[STAMP_HEADER];
    const verdict = await verifyStamp(Array.isArray(header) ? undefined : header, {
      credential: { tenantId: auth.tenantId, instanceId: auth.instanceId, hostId: auth.hostId ?? null },
      method: req.method ?? '',
      rawTarget: req.url ?? '',
      body,
      tlsClientHost: clientHost,
      now: now(),
    }, { hosts: o.registry, nonces: o.nonces });
    if (verdict.ok) return;
    o.log({ level: 'warn', event: 'model.stamp-rejected', tenantId: auth.tenantId, instanceId: auth.instanceId, hostId: clientHost, code: verdict.code, reason: verdict.reason });
    await Promise.resolve().then(() => o.audit.record({ type: 'model.stamp-rejected', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after: { reason: verdict.code, detail: verdict.reason, hostId: clientHost, instanceId: auth.instanceId } })).catch(() => o.log({ level: 'alert', event: 'audit.write-failed', type: 'model.stamp-rejected' }));
    throw stampError(verdict.status, verdict.code);
  };

  const server: Server = createServer({ ca: o.tls.ca, cert: o.tls.cert, key: o.tls.key, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const clientHost = clientHostOf(req.socket as TLSSocket, o.hosts);
      if (clientHost === undefined) throw new GatewayError(403, 'stamp-host-mismatch', '客户端证书不属于个人宿主');
      // Raw target, never normalised: exactly these two routes.
      const target = req.url ?? '';
      const isModels = req.method === 'GET' && target === '/v1/models';
      const isCompletion = req.method === 'POST' && target === '/v1/chat/completions';
      if (!isModels && !isCompletion) throw new GatewayError(404, 'not_found', '接口不存在');
      const auth = await svc.authorize(req.headers.authorization);
      await o.guard.check(auth);
      const raw = await readRaw(req);
      await verify(req, auth, clientHost, raw);
      if (isModels) return handlers.models(auth, res);
      await handlers.complete(auth, parseCompletionBody(raw), res);
    })().catch((error: unknown) => sendGatewayError(res, error, o.log));
  });
  await new Promise<void>((resolve) => server.listen(o.port, o.host, resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://${o.host}:${port}`,
    port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
