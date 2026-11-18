// The read-only internal package source (spec 040 design 5.1, AC4; from the PX-E11 prototype `startPkgSource`). One
// HTTPS listener per personal network address (TLS 1.3, client certificate from the development CA with a manifest
// host SAN). Every request: registry-form GET target, relay stamp with a view claim, the authorised view of the
// preparation record (`auth_pkg_instance`), `vw` ⊆ authorised view, every archive present and visible to the host's
// tenant; metadata lists only versions in the view, package files are re-checked against their integrity value.
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { integrityOf, viewPackument, viewTarball, ViewRefusal } from '@guling/core';
import { clientHostOf, matchPkg, parseStamp, STAMP_HEADER, verifyStamp, type HostRegistry, type NonceStore } from '@guling/relay-stamp';
import type { ArchiveStore, StoredPackage, ViewContext } from './store.ts';

export interface PkgView {
  tenantId: string;
  view: string[];
  startedAt: Date;
}

/** `auth_pkg_instance(instance, host, generation)` (guling_pkgsrc). Throws when unavailable. */
export interface PkgViewAuth {
  view(instanceId: string, hostId: string, generation: number): Promise<PkgView | undefined>;
}

export interface PackageSourceOptions {
  host: string;
  port: number;
  tls: { ca: string; cert: string; key: string };
  hosts: ReadonlySet<string>;
  registry: HostRegistry;
  nonces: NonceStore;
  auth: PkgViewAuth;
  store: ArchiveStore;
  /** PERSONAL_PREPARE_TIMEOUT_MS: an older `preparing` record no longer authorises a view. */
  prepareTimeoutMs: number;
  log: (e: Record<string, unknown>) => void;
  now?: () => number;
}

export interface Listening {
  url: string;
  port: number;
  close(): Promise<void>;
}

class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const MESSAGES: Record<number, string> = { 403: '请求未获授权', 404: '包不在本次准备的视图中', 409: '视图中的包不能提供', 500: '包文件完整性不符，拒绝提供', 503: '包源暂不可用' };

function send(res: ServerResponse, status: number, body: Buffer | string, type = 'application/json'): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

export function createHandler(o: Omit<PackageSourceOptions, 'host' | 'port' | 'tls'>) {
  const now = o.now ?? Date.now;
  return async (req: IncomingMessage, clientHost: string | undefined): Promise<{ status: number; body: Buffer | string; type?: string; served?: string }> => {
    const ctx: Record<string, unknown> = { hostId: clientHost };
    try {
      if (clientHost === undefined) throw new Refusal(403, 'stamp-host-mismatch');
      const target = req.url ?? '';
      const pkg = matchPkg(req.method ?? '', target);
      if (pkg === undefined) throw new Refusal(404, 'not-in-view');
      ctx.pathTemplate = pkg.kind === 'tarball' ? '/{package}/-/{file}' : '/{package}';
      const header = req.headers[STAMP_HEADER];
      const stamp = Array.isArray(header) ? undefined : header;
      if (stamp === undefined || stamp === '') throw new Refusal(403, 'stamp-missing');
      const peek = parseStamp(stamp);
      if (peek === undefined || peek.claims.gen === undefined || peek.claims.vw === undefined) throw new Refusal(403, 'stamp-invalid');
      ctx.instanceId = peek.claims.inst;
      ctx.generation = peek.claims.gen;
      let authorised: PkgView | undefined;
      try {
        authorised = await o.auth.view(peek.claims.inst, peek.claims.host, peek.claims.gen);
      } catch {
        throw new Refusal(503, 'auth-unavailable');
      }
      if (authorised === undefined || now() - authorised.startedAt.getTime() > o.prepareTimeoutMs) throw new Refusal(403, 'view-not-authorized');
      const verdict = await verifyStamp(stamp, { credential: { tenantId: authorised.tenantId, instanceId: peek.claims.inst, hostId: peek.claims.host }, method: req.method ?? '', rawTarget: target, body: Buffer.alloc(0), tlsClientHost: clientHost, now: now(), expectView: true }, { hosts: o.registry, nonces: o.nonces });
      if (!verdict.ok) throw new Refusal(verdict.status, verdict.code);
      const allowed = new Set(authorised.view);
      const view = verdict.claims.vw!;
      if (!view.every((h) => allowed.has(h))) throw new Refusal(403, 'view-not-authorized');
      const archives: StoredPackage[][] = [];
      const vctx: ViewContext = { tenantId: authorised.tenantId, instanceId: peek.claims.inst, hostId: peek.claims.host, generation: peek.claims.gen };
      for (const h of view) {
        let a: StoredPackage[] | undefined;
        try {
          // Spec 041 AC17: visibility (revocation lists included) is decided by the store on every request.
          if (!(await o.store.visibleTo(vctx, h))) throw new Refusal(403, 'archive-not-visible');
          a = await o.store.get(vctx, h);
        } catch (error) {
          if (error instanceof Refusal) throw error;
          throw new Refusal(503, 'store-unavailable');
        }
        if (a === undefined) throw new Refusal(403, 'view-not-authorized');
        archives.push(a);
      }
      const candidates = (name: string, version?: string) =>
        archives.flatMap((a, i) => a.filter((p) => p.name === name && (version === undefined || p.version === version)).map((p) => ({ p, sha: view[i]! })));
      const refused = (error: unknown): never => {
        if (error instanceof ViewRefusal) {
          if (error.status === 409) o.log({ level: 'alert', event: `package-source.${error.code === 'non-registry-spec' ? 'non-registry-spec' : 'name-version-conflict'}`, ...ctx });
          throw new Refusal(error.status, error.code);
        }
        throw error;
      };
      if (pkg.kind === 'tarball') {
        const list = candidates(pkg.name, pkg.version);
        let p: StoredPackage;
        try {
          p = viewTarball(list.map((x) => x.p));
        } catch (error) {
          return refused(error);
        }
        const sha = list.find((x) => x.p === p)!.sha;
        let bytes: Buffer | undefined;
        try {
          bytes = await o.store.packageFile(vctx, sha, p.name, p.version);
        } catch {
          throw new Refusal(503, 'store-unavailable');
        }
        if (bytes === undefined || integrityOf(bytes) !== p.integrity) {
          o.log({ level: 'alert', event: 'package-source.integrity-mismatch', ...ctx });
          throw new Refusal(500, 'integrity-mismatch-refused');
        }
        o.log({ event: 'package-source.served', ...ctx, package: `${p.name}@${p.version}` });
        return { status: 200, body: bytes, type: 'application/octet-stream', served: `${p.name}@${p.version}` };
      }
      try {
        return { status: 200, body: JSON.stringify(viewPackument(pkg.name, candidates(pkg.name).map((x) => x.p))) };
      } catch (error) {
        return refused(error);
      }
    } catch (error) {
      const r = error instanceof Refusal ? error : new Refusal(500, 'internal');
      o.log({ level: r.status >= 500 ? 'error' : 'warn', event: 'package-source.refused', status: r.status, reason: r.code, ...ctx });
      return { status: r.status, body: JSON.stringify({ code: r.code, message: MESSAGES[r.status] ?? '请求被拒绝' }) };
    }
  };
}

export async function listenPackageSource(o: PackageSourceOptions): Promise<Listening> {
  const handle = createHandler(o);
  const server: Server = createServer({ ca: o.tls.ca, cert: o.tls.cert, key: o.tls.key, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, (req, res) => {
    // Never a request body (GET only): drain and ignore anything the client sends.
    req.resume();
    const clientHost = clientHostOf(req.socket as TLSSocket, o.hosts);
    void handle(req, clientHost).then((r) => send(res, r.status, r.body, r.type));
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
