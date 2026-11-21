// The read-only internal package source (spec 040 design 5.1, AC4; from the PX-E11 prototype `startPkgSource`). One
// HTTPS listener per personal network address (TLS 1.3, client certificate from the development CA with a manifest
// host SAN). Every request: registry-form GET target, relay stamp with a view claim, the authorised view of the
// preparation record (`auth_pkg_instance`), `vw` ⊆ authorised view, every archive present and visible to the host's
// tenant; metadata lists only versions in the view, package files are re-checked against their integrity value.
import { randomBytes } from 'node:crypto';
import { INTL, type CryptoSuite } from '@guling/crypto';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { integrityOf, viewPackument, viewTarball, ViewRefusal } from '@guling/core';
import { clientHostOf, matchPkg, parseStamp, STAMP_HEADER, verifyStamp, type HostRegistry, type NonceStore } from '@guling/relay-stamp';
import type { ArchiveStore, AuthorArchiveStore, StoredPackage, ViewContext } from './store.ts';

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
  /**
   * Spec 043 AC2 / AC5: this listener's class. `personal` (kernel-p*): personal hosts only, `vk: author` refused.
   * `authoring` (kernel-pn1): non-production personal hosts only; `vk: prep` (an authoring instance's preparation) and
   * `vk: author` (its author view). Default `personal`.
   */
  listenerClass?: 'personal' | 'authoring';
  /** The author view store (authoring listener). */
  author?: AuthorArchiveStore;
  /** PACKAGE_SOURCE_AUTHOR_RPM (60–6000, default 600): author-view requests per instance and minute. */
  authorRpm?: number;
  log: (e: Record<string, unknown>) => void;
  now?: () => number;
  /** Spec 021 A1: the stamp versions the deployment suite allows; default intl {1}. */
  stampVersions?: ReadonlySet<1 | 2>;
  /**
   * Spec 021 A17 (coordinator decision 1 / 4): the log's member digest — an HMAC under a key that exists only in this
   * process's memory (`processMemberMac`), never a plain hash; default: a fresh per-handler key.
   */
  memberMac?: (memberId: string) => string;
}

/**
 * The package source's member digest for logs (spec 021 table A A17): the suite's HMAC under 32 random bytes generated at
 * start-up and kept only in memory (no OpenBao or Transit access), first 12 hex. Correlatable within one process only.
 */
export function processMemberMac(suite: Pick<CryptoSuite, 'hmac'>, key: Buffer = randomBytes(32)): (memberId: string) => string {
  return (memberId) => suite.hmac(key, Buffer.from(memberId, 'utf8')).toString('hex').slice(0, 12);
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

const MESSAGES: Record<number, string> = { 403: '请求未获授权', 404: '包不在本次准备的视图中', 409: '视图中的包不能提供', 429: '请求过于频繁', 500: '包文件完整性不符，拒绝提供', 503: '包源暂不可用' };

/** Spec 043 AC5 (L9): a token bucket per instance for author-view requests. */
export class InstanceRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly perMinute: number;
  private readonly now: () => number;
  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }
  take(key: string): boolean {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.perMinute, at: t };
    b.tokens = Math.min(this.perMinute, b.tokens + ((t - b.at) / 60_000) * this.perMinute);
    b.at = t;
    if (this.buckets.size > 10_000) this.buckets.clear();
    this.buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}

/**
 * Security review L6: refusal logs are sampled per instance — at most `perMinute` lines per key and minute; the number
 * suppressed is reported once when the key's window rolls over (a flood of refused requests cannot flood the log).
 */
export class RefusalLogSampler {
  private readonly windows = new Map<string, { start: number; logged: number; suppressed: number }>();
  private readonly perMinute: number;
  private readonly now: () => number;
  constructor(perMinute: number, now: () => number = Date.now) {
    this.perMinute = perMinute;
    this.now = now;
  }
  /** Whether to log this refusal; `suppressed` > 0: the previous window's suppressed count to report now. */
  take(key: string): { log: boolean; suppressed: number } {
    const t = this.now();
    let w = this.windows.get(key);
    let suppressed = 0;
    if (w === undefined || t - w.start >= 60_000) {
      suppressed = w?.suppressed ?? 0;
      if (this.windows.size > 10_000) this.windows.clear();
      w = { start: t, logged: 0, suppressed: 0 };
      this.windows.set(key, w);
    }
    if (w.logged < this.perMinute) {
      w.logged++;
      return { log: true, suppressed };
    }
    w.suppressed++;
    return { log: false, suppressed };
  }
}

function send(res: ServerResponse, status: number, body: Buffer | string, type = 'application/json'): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

export function createHandler(o: Omit<PackageSourceOptions, 'host' | 'port' | 'tls'>) {
  const now = o.now ?? Date.now;
  const listenerClass = o.listenerClass ?? 'personal';
  const hostClasses = listenerClass === 'authoring' ? ['personal-nonprod'] : ['personal'];
  const limiter = new InstanceRateLimiter(o.authorRpm ?? 600, now);
  // Security review L6: a cheap token keyed on (TLS host, stamp `inst`) before any database work on the author path;
  // twice the verified limit so that only floods (including unauthorised ones) are cut off before the database.
  const preAuth = new InstanceRateLimiter(2 * (o.authorRpm ?? 600), now);
  const sampler = new RefusalLogSampler(20, now);
  const memberMac = o.memberMac ?? processMemberMac(INTL);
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
      if (peek === undefined || peek.claims.vk === undefined) throw new Refusal(403, 'stamp-invalid');
      if (peek.claims.vk === 'author') {
        // Spec 043 AC5: only the authoring listener serves author views; a personal host's author claim is refused.
        if (listenerClass !== 'authoring' || o.author === undefined) throw new Refusal(403, 'view-kind-invalid');
        return await authorRequest(req, pkg, stamp, peek.claims.inst, peek.claims.host, clientHost, ctx);
      }
      if (peek.claims.gen === undefined || peek.claims.vw === undefined) throw new Refusal(403, 'stamp-invalid');
      ctx.instanceId = peek.claims.inst;
      ctx.generation = peek.claims.gen;
      let authorised: PkgView | undefined;
      try {
        authorised = await o.auth.view(peek.claims.inst, peek.claims.host, peek.claims.gen);
      } catch {
        throw new Refusal(503, 'auth-unavailable');
      }
      if (authorised === undefined || now() - authorised.startedAt.getTime() > o.prepareTimeoutMs) throw new Refusal(403, 'view-not-authorized');
      const verdict = await verifyStamp(stamp, { credential: { tenantId: authorised.tenantId, instanceId: peek.claims.inst, hostId: peek.claims.host }, method: req.method ?? '', rawTarget: target, body: Buffer.alloc(0), tlsClientHost: clientHost, now: now(), expectView: 'pkg', hostClasses }, { hosts: o.registry, nonces: o.nonces, ...(o.stampVersions === undefined ? {} : { versions: o.stampVersions }) });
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
      const sample = sampler.take(`${String(ctx.hostId ?? '')}|${String(ctx.instanceId ?? '')}`);
      if (sample.suppressed > 0) o.log({ level: 'warn', event: 'package-source.refusals-suppressed', hostId: ctx.hostId, instanceId: ctx.instanceId, count: sample.suppressed });
      if (sample.log) o.log({ level: r.status >= 500 ? 'error' : 'warn', event: 'package-source.refused', status: r.status, reason: r.code, ...ctx });
      return { status: r.status, body: JSON.stringify({ code: r.code, message: MESSAGES[r.status] ?? '请求被拒绝' }) };
    }
  };

  /**
   * Spec 043 AC5: an author-view request. Tenant and member come only from the database (`auth_pkg_author`: the
   * authoring instance on exactly this host, pinned to its active tenant, the member still in the space); the stamp is
   * verified against them; per-instance rate limit; the same registry rules as a preparation view. A 404 never logs the
   * package name (only its length).
   */
  async function authorRequest(req: IncomingMessage, pkg: NonNullable<ReturnType<typeof matchPkg>>, stamp: string, inst: string, host: string, clientHost: string, ctx: Record<string, unknown>): Promise<{ status: number; body: Buffer | string; type?: string; served?: string }> {
    const store = o.author!;
    ctx.view = 'author';
    ctx.instanceId = inst;
    if (!preAuth.take(`${clientHost}|${inst}`)) throw new Refusal(429, 'rate-limited');
    let authorised: { tenantId: string; memberId: string } | undefined;
    try {
      authorised = await store.authorise(inst, host);
    } catch {
      throw new Refusal(503, 'auth-unavailable');
    }
    if (authorised === undefined) throw new Refusal(403, 'author-view-not-authorized');
    const verdict = await verifyStamp(stamp, { credential: { tenantId: authorised.tenantId, instanceId: inst, hostId: host }, method: req.method ?? '', rawTarget: req.url ?? '', body: Buffer.alloc(0), tlsClientHost: clientHost, now: now(), expectView: 'pkg', hostClasses }, { hosts: o.registry, nonces: o.nonces, ...(o.stampVersions === undefined ? {} : { versions: o.stampVersions }) });
    if (!verdict.ok) throw new Refusal(verdict.status, verdict.code);
    if (!limiter.take(inst)) throw new Refusal(429, 'rate-limited');
    ctx.memberSha = memberMac(authorised.memberId);
    const actx = { tenantId: authorised.tenantId, instanceId: inst, hostId: host };
    let list: Awaited<ReturnType<AuthorArchiveStore['packages']>>;
    try {
      list = await store.packages(actx, pkg.name);
    } catch {
      throw new Refusal(503, 'store-unavailable');
    }
    const candidates = list.filter((x) => pkg.kind !== 'tarball' || x.p.version === pkg.version);
    const refused = (error: unknown): never => {
      if (error instanceof ViewRefusal) {
        if (error.status === 404) ctx.nameLength = pkg.name.length;
        else o.log({ level: 'alert', event: `package-source.${error.code === 'non-registry-spec' ? 'non-registry-spec' : 'name-version-conflict'}`, ...ctx });
        throw new Refusal(error.status, error.code);
      }
      throw error;
    };
    if (pkg.kind === 'tarball') {
      let p: StoredPackage;
      try {
        p = viewTarball(candidates.map((x) => x.p));
      } catch (error) {
        return refused(error);
      }
      const hit = candidates.find((x) => x.p === p)!;
      let bytes: Buffer | undefined;
      try {
        bytes = await store.packageFile(actx, hit.sha256, hit.p);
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
      return { status: 200, body: JSON.stringify(viewPackument(pkg.name, candidates.map((x) => x.p))) };
    } catch (error) {
      return refused(error);
    }
  }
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
