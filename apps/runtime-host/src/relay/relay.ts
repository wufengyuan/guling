// The relay of one personal instance (spec 039 design 5; rewritten from `experiments/px-gates/host/relay.ts`). Runs in
// the host process (uid 10010). Two Unix sockets in the instance's `up/` (bind-mounted read-only into the sandbox) each
// lead to one fixed upstream over mTLS. Every request is parsed strictly, compared with the upstream's exact allowlist,
// stripped of hop-by-hop, stamp and forwarding headers, stamped with this host's key and forwarded over a shared
// keep-alive agent. Responses are re-framed (chunked), so SSE streams through.
import { request as httpsRequest, type Agent } from 'node:https';
import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { signStamp, STAMP_HEADER, type StampKey, type StampView } from '@guling/relay-stamp';
import { FramingError, parseRequest, SMUGGLING_REASONS, type ParsedRequest } from './parse.ts';
import type { UpstreamRule } from './upstreams.ts';

export const CREDENTIAL_HEADERS = ['authorization', 'x-guling-session'] as const;
const STRIPPED = (n: string) => (n.startsWith('x-guling-') && n !== 'x-guling-session') || n === 'forwarded' || n.startsWith('x-forwarded-') || n === 'via' || n === 'x-real-ip';
const HOP = new Set(['connection', 'keep-alive', 'te', 'trailer', 'proxy-connection', 'proxy-authorization', 'transfer-encoding', 'content-length', 'host', 'upgrade', 'expect', 'http2-settings']);

export interface UpstreamTarget {
  rule: UpstreamRule;
  /** https://<name>:<port> */
  url: URL;
  /** Fixed TLS server name (the certificate's SAN). */
  servername: string;
  /** Shared keep-alive agent carrying the mTLS client certificate (design 5 "连接复用"). */
  agent: Agent;
}

export interface RelayConfig {
  hostId: string;
  tenantId: string;
  instanceId: string;
  upDir: string;
  key: StampKey;
  upstreams: readonly UpstreamTarget[];
  log: (e: Record<string, unknown>) => void;
  /** Connections per instance across both upstreams (RELAY_CONN_MAX, default 16). */
  connMax?: number;
  headerTimeoutMs?: number;
  responseTimeoutMs?: number;
  responseMaxBytes?: number;
  alertThreshold?: number;
  now?: () => number;
  /**
   * `pkg` relays: the view signed into every stamp — a preparation's (`vk: prep`, its archives and generation; spec 040
   * AC4) or an authoring instance's author view (`vk: author`, computed by the package source; spec 043 AC5).
   */
  view?: StampView;
  /** `pkg` relays: called for every package file the upstream answered 200 (the "served packages", a host-side fact). */
  onServed?: (pkg: { name: string; version: string }) => void;
  /** `pkg` relays: per package file and cumulative response caps. */
  pkgFileMaxBytes?: number;
  pkgTotalMaxBytes?: number;
  /** Spec 044 (security L6): the instance's exact data mount paths for the `dp` upstream (set by the server). */
  dataMountPaths?: () => readonly string[];
  /** Spec 044 (security L3): requests per minute to the `dp` upstream for this instance (RELAY_DP_RPM_PER_INSTANCE). */
  dpRpm?: number;
}

type RelayConfigResolved = Required<Omit<RelayConfig, 'now' | 'view'>> & { now: () => number; view: RelayConfig['view'] };
export const DEFAULT_DP_RPM = 600;

function refuse(sock: Socket, status: number, reason: string): void {
  const body = JSON.stringify({ error: 'relay-refused', reason });
  sock.end(`HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

/** Hop-by-hop headers named in `Connection` are dropped too (RFC 9110 7.6.1). */
function connectionListed(headers: readonly [string, string][]): Set<string> {
  return new Set(headers.filter(([k]) => k === 'connection').flatMap(([, v]) => v.toLowerCase().split(',').map((s) => s.trim()).filter(Boolean)));
}

export class InstanceRelays {
  private readonly cfg: RelayConfigResolved;
  private readonly servers: Server[] = [];
  private readonly sockets = new Set<Socket>();
  private connections = 0;
  private readonly counts = new Map<string, number>();
  private readonly recent: number[] = [];
  private alertedAt = 0;

  private pkgTotal = 0;
  /** Spec 044: dp request times of the current minute (per-instance rate limit). */
  private readonly dpRecent: number[] = [];

  constructor(config: RelayConfig) {
    for (const u of config.upstreams) if (u.url.protocol !== 'https:') throw new Error('relay upstreams must be https');
    if (config.upstreams.some((u) => u.rule.name === 'pkg') && config.view === undefined) throw new Error('a pkg relay needs a view');
    this.cfg = { connMax: 16, headerTimeoutMs: 30_000, responseTimeoutMs: 30 * 60_000, responseMaxBytes: 256 * 1024 * 1024, alertThreshold: 20, now: Date.now, view: undefined as never, onServed: () => undefined, pkgFileMaxBytes: 64 * 1024 * 1024, pkgTotalMaxBytes: 512 * 1024 * 1024, dataMountPaths: () => [], dpRpm: DEFAULT_DP_RPM, ...config } as RelayConfigResolved;
  }

  /** Refusals by reason (GET /instances `relayRefused`). */
  refused(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }

  async start(): Promise<void> {
    for (const u of this.cfg.upstreams) {
      const path = join(this.cfg.upDir, u.rule.socket);
      removeSocket(path);
      const server = createServer((sock) => this.accept(sock, u));
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, () => resolve());
      });
      // 0666: the sandbox runs as uid 65534 and must be able to connect (design 3.1 N2).
      chmodSync(path, 0o666);
      this.servers.push(server);
    }
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.servers.length = 0;
    // The host process removes its own sockets (the launcher never touches `up/` contents, N1).
    for (const u of this.cfg.upstreams) removeSocket(join(this.cfg.upDir, u.rule.socket));
  }

  private record(u: UpstreamTarget, decision: 'forwarded' | 'refused' | 'upstream-error', reason: string, method?: string, pathTemplate?: string): void {
    this.cfg.log({ relay: u.rule.name, inst: this.cfg.instanceId, decision, reason, ...(method === undefined ? {} : { method }), ...(pathTemplate === undefined ? {} : { pathTemplate }) });
    if (decision !== 'refused') return;
    this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
    const now = this.cfg.now();
    this.recent.push(now);
    while (this.recent.length > 0 && this.recent[0]! < now - 60_000) this.recent.shift();
    if (SMUGGLING_REASONS.has(reason) || (this.recent.length >= this.cfg.alertThreshold && now - this.alertedAt >= 60_000)) {
      if (!SMUGGLING_REASONS.has(reason)) this.alertedAt = now;
      this.cfg.log({ level: 'warn', event: 'relay.refusal-alert', relay: u.rule.name, inst: this.cfg.instanceId, reason, lastMinute: this.recent.length });
    }
  }

  private accept(sock: Socket, u: UpstreamTarget): void {
    sock.on('error', () => undefined);
    if (this.connections >= this.cfg.connMax) {
      this.record(u, 'refused', 'connection-limit');
      refuse(sock, 503, 'connection-limit');
      return;
    }
    this.connections++;
    this.sockets.add(sock);
    let headerTimer: NodeJS.Timeout | undefined;
    sock.once('close', () => {
      clearTimeout(headerTimer);
      this.connections--;
      this.sockets.delete(sock);
    });
    let buf = Buffer.alloc(0);
    let busy = false;
    let closed = false;
    headerTimer = setTimeout(() => {
      if (!busy && !closed) {
        closed = true;
        this.record(u, 'refused', 'header-timeout');
        refuse(sock, 408, 'header-timeout');
      }
    }, this.cfg.headerTimeoutMs);
    headerTimer.unref();
    const stop = (status: number, reason: string, method?: string) => {
      closed = true;
      this.record(u, 'refused', reason, method);
      refuse(sock, status, reason);
    };
    const pump = async (): Promise<void> => {
      if (busy || closed) return;
      busy = true;
      try {
        for (;;) {
          let parsed;
          try {
            parsed = parseRequest(buf, u.rule.limits);
          } catch (error) {
            const fe = error instanceof FramingError ? error : new FramingError(400, 'parse-error');
            return stop(fe.status, fe.reason);
          }
          if (parsed === undefined) return;
          clearTimeout(headerTimer);
          buf = buf.subarray(parsed.used);
          const verdict = this.check(parsed.req, u);
          if (verdict !== undefined) return stop(verdict.status, verdict.reason, parsed.req.method);
          const ok = await this.forward(parsed.req, u, sock);
          if (!ok || parsed.req.close) {
            closed = true;
            sock.end();
            return;
          }
        }
      } finally {
        busy = false;
      }
    };
    sock.on('data', (d: Buffer) => {
      if (closed) return;
      buf = Buffer.concat([buf, d]);
      if (buf.length > u.rule.limits.maxBodyBytes + u.rule.limits.maxHeaderBytes + 64) return stop(413, 'buffer-limit');
      void pump();
    });
  }

  /** Allowlist (exact equality) and credential-header rules; undefined when the request may be forwarded. */
  private check(req: ParsedRequest, u: UpstreamTarget): { status: number; reason: string } | undefined {
    const n = (h: string) => req.headers.filter(([k]) => k === h).length;
    const auth = n('authorization');
    const sess = n('x-guling-session');
    if (u.rule.match !== undefined) {
      if (u.rule.match(req.method, req.target) === undefined) return { status: 403, reason: 'not-allowlisted' };
      if (auth > 0 || sess > 0) return { status: 400, reason: 'credential-header-refused' };
      if (req.body.length > 0 || req.headers.some(([k]) => k === 'content-length' || k === 'transfer-encoding')) return { status: 400, reason: 'body-refused' };
      return undefined;
    }
    const extra = u.rule.name === 'dp' ? this.cfg.dataMountPaths() : [];
    if (!u.rule.allow(this.cfg.instanceId, extra).some(([m, p]) => m === req.method && p === req.target)) return { status: 403, reason: 'not-allowlisted' };
    if (u.rule.name === 'dp') {
      const now = this.cfg.now();
      while (this.dpRecent.length > 0 && this.dpRecent[0]! <= now - 60_000) this.dpRecent.shift();
      if (this.dpRecent.length >= this.cfg.dpRpm) return { status: 429, reason: 'rate-limited' };
      this.dpRecent.push(now);
    }
    if (auth > 1 || sess > 1 || (auth > 0 && sess > 0)) return { status: 400, reason: 'credential-header-ambiguous' };
    const other = u.rule.credential === 'authorization' ? sess : auth;
    if (other > 0) return { status: 400, reason: 'credential-header-wrong' };
    // A body on MCP GET / DELETE is judged by the data plane (400, N8): it is stamped and forwarded like any request.
    return undefined;
  }

  private forward(req: ParsedRequest, u: UpstreamTarget, sock: Socket): Promise<boolean> {
    const listed = connectionListed(req.headers);
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of req.headers) {
      if (STRIPPED(k) || HOP.has(k) || listed.has(k)) continue;
      headers[k] = headers[k] === undefined ? v : ([] as string[]).concat(headers[k]!, v);
    }
    const pkg = u.rule.match?.(req.method, req.target);
    headers[STAMP_HEADER] = signStamp(this.cfg.key, { host: this.cfg.hostId, tenant: this.cfg.tenantId, inst: this.cfg.instanceId, m: req.method, p: req.target, body: req.body, ...(u.rule.name === 'pkg' ? { view: this.cfg.view! } : {}) });
    headers['content-length'] = String(req.body.length);
    headers.host = u.url.host;
    const template = pkg === undefined ? req.target.replace(this.cfg.instanceId, '{instanceId}') : pkg.kind === 'tarball' ? '/{package}/-/{file}' : '/{package}';
    const fileCap = pkg === undefined ? this.cfg.responseMaxBytes : pkg.kind === 'tarball' ? this.cfg.pkgFileMaxBytes : 16 * 1024 * 1024;
    this.record(u, 'forwarded', 'allowed', req.method, template);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const ureq = httpsRequest({ host: u.url.hostname, port: u.url.port, method: req.method, path: req.target, headers, agent: u.agent, servername: u.servername }, (ures) => {
        const lines = [`HTTP/1.1 ${ures.statusCode} ${ures.statusMessage ?? ''}`];
        for (let i = 0; i < ures.rawHeaders.length; i += 2) {
          const k = ures.rawHeaders[i]!;
          if (HOP.has(k.toLowerCase())) continue;
          lines.push(`${k}: ${ures.rawHeaders[i + 1]}`);
        }
        const noBody = req.method === 'HEAD' || ures.statusCode === 204 || ures.statusCode === 304;
        if (!noBody) lines.push('transfer-encoding: chunked');
        lines.push(`connection: ${req.close ? 'close' : 'keep-alive'}`);
        sock.write(`${lines.join('\r\n')}\r\n\r\n`);
        let total = 0;
        ures.on('data', (c: Buffer) => {
          total += c.length;
          if (pkg !== undefined) this.pkgTotal += c.length;
          if (total > fileCap || (pkg !== undefined && this.pkgTotal > this.cfg.pkgTotalMaxBytes)) {
            this.record(u, 'upstream-error', 'response-too-large');
            ures.destroy();
            sock.destroy();
            return done(false);
          }
          if (!noBody && c.length > 0) sock.write(`${c.length.toString(16)}\r\n${c.toString('latin1')}\r\n`, 'latin1');
        });
        ures.on('end', () => {
          if (!noBody) sock.write('0\r\n\r\n');
          if (pkg?.kind === 'tarball' && ures.statusCode === 200) this.cfg.onServed({ name: pkg.name, version: pkg.version });
          done(true);
        });
        ures.on('error', () => {
          sock.destroy();
          done(false);
        });
      });
      const timer = setTimeout(() => ureq.destroy(new Error('response-timeout')), this.cfg.responseTimeoutMs);
      timer.unref();
      sock.once('close', () => {
        if (!settled) ureq.destroy();
      });
      ureq.on('error', (error) => {
        if (settled) return;
        this.record(u, 'upstream-error', (error as NodeJS.ErrnoException).code ?? 'upstream-error');
        refuse(sock, 502, 'upstream-error');
        done(false);
      });
      ureq.end(req.body);
    });
  }
}

function removeSocket(path: string): void {
  try {
    if (lstatSync(path).isSocket()) unlinkSync(path);
  } catch {
    // absent
  }
}
