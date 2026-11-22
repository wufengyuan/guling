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
  /** Spec 043 AC2: the registered host classes accepted (`personal`, or `personal-nonprod` on the authoring listener). */
  hostClasses?: readonly string[];
  registry: HostRegistry;
  nonces: NonceStore;
  /** Spec 021 A1: the stamp versions the deployment suite allows (`verifiersFor(suite).stampVersions`); default intl {1}. */
  stampVersions?: ReadonlySet<1 | 2>;
  audit: AuditSink;
  guard: ListenerGuard;
  log: (e: Record<string, unknown>) => void;
  now?: () => number;
  /** Spec 040 AC14: the instance's turn window (database, ≤ 1 s cache); throws when unavailable. */
  turns: { open(instanceId: string): Promise<boolean> };
  /** Spec 023 AC18 (M3): test-only recorder of inbound request bodies before EgressGuard (compose-dev isolation only). */
  record?: (e: { tenantId: string; instanceId: string; body: string }) => void;
}

/**
 * `model.outside-turn` audit rate limit (spec 040 AC14): one row per instance per minute; the suppressed count is written
 * by a timer every 60 s.
 */
export class OutsideTurnAudit {
  private readonly last = new Map<string, { at: number; tenantId: string; suppressed: number }>();
  private readonly audit: AuditSink;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly now: () => number;
  constructor(audit: AuditSink, log: (e: Record<string, unknown>) => void, now: () => number = Date.now) {
    this.audit = audit;
    this.log = log;
    this.now = now;
  }
  async record(tenantId: string, instanceId: string): Promise<void> {
    const e = this.last.get(instanceId);
    if (e !== undefined && this.now() - e.at < 60_000) {
      e.suppressed += 1;
      return;
    }
    this.last.set(instanceId, { at: this.now(), tenantId, suppressed: 0 });
    await this.write(tenantId, instanceId, 0);
  }
  /** Timer (every 60 s): one row per instance with a non-zero suppressed count. */
  async flush(): Promise<void> {
    for (const [instanceId, e] of this.last) {
      if (e.suppressed > 0) {
        const n = e.suppressed;
        e.suppressed = 0;
        await this.write(e.tenantId, instanceId, n);
      }
      if (this.now() - e.at > 120_000 && e.suppressed === 0) this.last.delete(instanceId);
    }
  }
  private async write(tenantId: string, instanceId: string, suppressed: number): Promise<void> {
    await Promise.resolve(this.audit.record({ type: 'model.outside-turn', tenantId, actor: 'system', target: instanceId, after: { instanceId, suppressed } })).catch(() => this.log({ level: 'alert', event: 'audit.write-failed', type: 'model.outside-turn' }));
  }
}

const stampError = (status: number, code: string) => new GatewayError(status, code, status === 503 ? '标注核对暂不可用' : '请求标注无效');

export async function listenPersonal(svc: ModelGatewayService, backends: Backends, o: PersonalListenerOptions): Promise<Listening> {
  const handlers = gatewayHandlers(svc, backends, o.log);
  const now = o.now ?? Date.now;
  const outside = new OutsideTurnAudit(o.audit, o.log, now);
  const flushTimer = setInterval(() => void outside.flush(), 60_000);
  flushTimer.unref();
  const verify = async (req: IncomingMessage, auth: GatewayAuth, clientHost: string, body: Buffer) => {
    const header = req.headers[STAMP_HEADER];
    const verdict = await verifyStamp(Array.isArray(header) ? undefined : header, {
      credential: { tenantId: auth.tenantId, instanceId: auth.instanceId, hostId: auth.hostId ?? null },
      method: req.method ?? '',
      rawTarget: req.url ?? '',
      body,
      tlsClientHost: clientHost,
      now: now(),
      ...(o.hostClasses === undefined ? {} : { hostClasses: o.hostClasses }),
    }, { hosts: o.registry, nonces: o.nonces, ...(o.stampVersions === undefined ? {} : { versions: o.stampVersions }) });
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
      // Default deny (spec 040 AC14): exactly these two routes; any other method or path is refused.
      if (!isModels && !isCompletion) throw new GatewayError(target === '/v1/models' || target === '/v1/chat/completions' ? 405 : 404, target === '/v1/models' || target === '/v1/chat/completions' ? 'method_not_allowed' : 'not_found', '接口不存在');
      const auth = await svc.authorize(req.headers.authorization);
      const release = await o.guard.admit(auth);
      res.once('close', release);
      const raw = await readRaw(req);
      await verify(req, auth, clientHost, raw);
      if (o.record !== undefined) {
        try {
          o.record({ tenantId: auth.tenantId, instanceId: auth.instanceId, body: raw.toString('utf8') });
        } catch {
          // A recorder failure never affects the request.
        }
      }
      if (isModels) return handlers.models(auth, res);
      // Spec 040 AC14 (R103): model requests only inside the instance's turn window; the database decides, never the relay.
      let open: boolean;
      try {
        open = await o.turns.open(auth.instanceId);
      } catch {
        throw new GatewayError(503, 'turn-state-unavailable', '回合状态暂不可用');
      }
      if (!open) {
        await outside.record(auth.tenantId, auth.instanceId);
        throw new GatewayError(409, 'outside-turn', '当前不在对话回合中，模型请求被拒绝');
      }
      await handlers.complete(auth, parseCompletionBody(raw), res);
    })().catch((error: unknown) => sendGatewayError(res, error, o.log));
  });
  await new Promise<void>((resolve) => server.listen(o.port, o.host, resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://${o.host}:${port}`,
    port,
    close: () => new Promise((resolve) => {
      clearInterval(flushTimer);
      void outside.flush();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
