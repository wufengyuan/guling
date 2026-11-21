// Data plane → data runner (spec 044 design 5; docs/04-api/openapi/data-plugin-runner.yaml). The runner comes from the
// mount (`auth_data_mount.runner_id`), its address and pinned tenant from DATA_RUNNERS; the server certificate must name
// that tenant (SAN `tenant-<id>.data-runner`) and the mount's tenant must equal it (security L1). mTLS with the client
// identity `data-plane`, a one-time Ed25519 call token per request, no redirects, responses ≤ 1 MiB, `structuredContent`
// kept as raw text for lossless parsing.
import { randomUUID } from 'node:crypto';
import { request } from 'node:https';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';
import { DataInvokerError, dataPlugins, type DataCallTarget, type DataInvoker, type RawDataResult } from '@guling/core';
import type { ServiceTokenSigner } from '@guling/crypto';

export const RESPONSE_LIMIT = 1024 * 1024 + 64 * 1024;
const TOOLS_TTL_MS = 60_000;

export interface RunnerClientOptions {
  runners: readonly dataPlugins.DataRunnerRef[];
  tls: { ca: string; cert: string; key: string };
  /** The call-token signer (kid `data-plane`, the data plane's service-token key; separate from the claims signer, kid `data-claims`). */
  signer: ServiceTokenSigner;
  timeoutMs: number;
  now?: () => number;
}

type Fetched = { status: number; body: string };

export class DataRunnerClient implements DataInvoker {
  private readonly o: RunnerClientOptions;
  private readonly tools = new Map<string, { at: number; list: Awaited<ReturnType<DataInvoker['toolsLive']>> }>();

  constructor(o: RunnerClientOptions) {
    this.o = o;
  }

  private runner(target: DataCallTarget): dataPlugins.DataRunnerRef {
    const r = this.o.runners.find((x) => x.runnerId === target.runnerId);
    // A runner unknown to this deployment or pinned to another tenant is never used (fail closed).
    if (r === undefined || r.tenantId !== target.tenantId) throw new DataInvokerError('unavailable');
    return r;
  }

  private token(target: DataCallTarget): string {
    return this.o.signer.sign({ sub: 'data-plane', aud: target.installId, iss: 'guling-data-plane', typ: 'data-call', tenantId: target.tenantId, sandboxKey: target.sandboxKey, jti: randomUUID() }, 60);
  }

  /** One HTTPS request with the runner's tenant checked in its certificate; 3xx and oversize are failures. */
  fetch(target: DataCallTarget, method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = this.o.timeoutMs): Promise<Fetched> {
    const r = this.runner(target);
    const url = new URL(path, r.url);
    const san = dataPlugins.runnerTenantSan(r.tenantId);
    return new Promise((resolve, reject) => {
      const req = request(url, {
        method,
        ca: this.o.tls.ca,
        cert: this.o.tls.cert,
        key: this.o.tls.key,
        minVersion: 'TLSv1.3',
        timeout: timeoutMs,
        headers: { authorization: `Bearer ${this.token(target)}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        checkServerIdentity: (host: string, cert: PeerCertificate) => {
          const e = checkServerIdentity(host, cert);
          if (e !== undefined) return e;
          const names = (cert.subjectaltname ?? '').split(',').map((s) => s.trim());
          return names.includes(`DNS:${san}`) ? undefined : new Error('runner certificate does not name the pinned tenant');
        },
      }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          return reject(new DataInvokerError('unavailable'));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > RESPONSE_LIMIT) req.destroy(new DataInvokerError('too-large'));
          else chunks.push(c);
        });
        res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', () => reject(new DataInvokerError('unavailable')));
      });
      req.on('timeout', () => req.destroy(new DataInvokerError('timeout')));
      req.on('error', (e) => reject(e instanceof DataInvokerError ? e : new DataInvokerError('unavailable')));
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  private static failure(f: Fetched, where: 'call' | 'tools'): DataInvokerError {
    let code = '';
    try {
      code = (JSON.parse(f.body) as { code?: string }).code ?? '';
    } catch {
      // no body
    }
    if (f.status === 502 && code === 'credential-leak') return new DataInvokerError('credential-leak', where);
    if (f.status === 429) return new DataInvokerError('busy');
    if (f.status === 504) return new DataInvokerError('timeout');
    if (f.status === 413) return new DataInvokerError('too-large');
    return new DataInvokerError('unavailable');
  }

  async call(target: DataCallTarget, tool: string, args: Record<string, unknown>, meta: { claims?: string }): Promise<RawDataResult & { errorCode?: string }> {
    const f = await this.fetch(target, 'POST', `/v1/sandboxes/${target.sandboxKey}/call`, { tool, arguments: args, ...(meta.claims === undefined ? {} : { claims: meta.claims }) }, this.o.timeoutMs + 2000);
    if (f.status !== 200) throw DataRunnerClient.failure(f, 'call');
    const r = JSON.parse(f.body) as { content?: unknown; structuredContentText?: unknown; isError?: unknown; errorCode?: unknown };
    return {
      content: Array.isArray(r.content) ? r.content : [],
      ...(typeof r.structuredContentText === 'string' ? { structuredContentText: r.structuredContentText } : {}),
      isError: r.isError === true,
      ...(typeof r.errorCode === 'string' ? { errorCode: r.errorCode } : {}),
    };
  }

  async toolsLive(target: DataCallTarget): Promise<Awaited<ReturnType<DataInvoker['toolsLive']>>> {
    const now = (this.o.now ?? Date.now)();
    const cached = this.tools.get(target.sandboxKey);
    if (cached !== undefined && now - cached.at < TOOLS_TTL_MS) return cached.list;
    const f = await this.fetch(target, 'GET', `/v1/sandboxes/${target.sandboxKey}/tools-live`);
    if (f.status !== 200) throw DataRunnerClient.failure(f, 'tools');
    const list = (JSON.parse(f.body) as unknown[]).filter((t): t is { name: string; description?: string; inputSchema?: unknown; signatureSha256: string; tooLarge: boolean } => t !== null && typeof t === 'object' && typeof (t as { name?: unknown }).name === 'string' && typeof (t as { signatureSha256?: unknown }).signatureSha256 === 'string');
    if (this.tools.size > 1000) this.tools.clear();
    this.tools.set(target.sandboxKey, { at: now, list });
    return list;
  }
}
