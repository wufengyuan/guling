// PX-E13 prototype (NOT product): the trusted per-instance relay outside the sandbox (ADR-0044 "中继").
// Listens on a Unix socket bind-mounted into the sandbox, parses every HTTP/1.1 request strictly (keep-alive and
// pipelining included), rejects ambiguous framing, strips client stamp / forwarding headers, enforces a method/path
// allowlist, attaches a per-request signed stamp and forwards to one fixed upstream. Responses are re-framed with
// chunked encoding so streaming (SSE) passes through. No redirects are followed (plain http.request).
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, rmSync } from 'node:fs';
import { makeStamp, STAMP_HEADER, type HostKey } from './stamp.ts';

export interface AllowRule { method: string; path: RegExp }
export interface RelayOptions {
  name: string; // upstream name: model | dp | pkg
  socketPath: string;
  upstream: string; // http://host:port
  inst: string;
  key: HostKey;
  allow: AllowRule[];
  /** Per-upstream credential header (review L1): the only credential header forwarded; any other is stripped. */
  credHeader: 'authorization' | 'x-guling-session' | 'none';
  connLimit: { count: number; max: number }; // shared across the instance's relays
  log: (e: Record<string, unknown>) => void;
  maxHeaderBytes?: number;
  maxBodyBytes?: number;
  responseTimeoutMs?: number;
  /** Part B (mTLS to the upstream, ADR-0033 form): used when `upstream` is https. */
  tls?: { ca: Buffer; cert?: Buffer; key?: Buffer; servername?: string };
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// PX-E13 finding: the session credential header is itself x-guling-session (ADR-0010), so only that one name is kept.
export const CREDENTIAL_HEADER = 'x-guling-session';
const STRIP = (n: string) => (n.startsWith('x-guling-') && n !== CREDENTIAL_HEADER) || n === 'forwarded' || n.startsWith('x-forwarded-') || n === 'via' || n === 'x-real-ip';
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'host', 'expect']);

export class FramingError extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) { super(reason); this.status = status; this.reason = reason; }
}

export interface ParsedRequest { method: string; target: string; headers: [string, string][]; body: Buffer; close: boolean }

/** Parse one request from the front of buf. Returns undefined when more bytes are needed. Throws FramingError. */
export function parseRequest(buf: Buffer, maxHeader = 16 * 1024, maxBody = 8 * 1024 * 1024): { req: ParsedRequest; used: number } | undefined {
  const end = buf.indexOf('\r\n\r\n');
  // Bare LF / CR anywhere in the head (also before the terminator has arrived): refuse at once instead of waiting.
  let area = (end < 0 ? buf.subarray(0, maxHeader) : buf.subarray(0, end + 4)).toString('latin1');
  if (end < 0 && area.endsWith('\r')) area = area.slice(0, -1);
  if (/\r(?!\n)|(?<!\r)\n/.test(area)) throw new FramingError(400, 'bare-cr-or-lf');
  if (end < 0) {
    if (buf.length > maxHeader) throw new FramingError(431, 'header-too-large');
    return undefined;
  }
  if (end > maxHeader) throw new FramingError(431, 'header-too-large');
  const head = buf.subarray(0, end).toString('latin1');
  // Bare CR or LF anywhere in the head is ambiguous.
  if (/\r(?!\n)|(?<!\r)\n/.test(head)) throw new FramingError(400, 'bare-cr-or-lf');
  const lines = head.split('\r\n');
  const m = /^([A-Z]+) (\/[^ ]*) HTTP\/1\.1$/.exec(lines[0] ?? '');
  if (!m) throw new FramingError(400, 'bad-request-line');
  const [, method, target] = m as unknown as [string, string, string];
  if (method === 'CONNECT') throw new FramingError(405, 'connect-refused');
  // eslint-disable-next-line no-control-regex -- the relay must reject control characters in the request target
  if (target.length > 2048 || /[\x00-\x20\x7f-\xff]/.test(target)) throw new FramingError(414, 'bad-target');
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith(' ') || line.startsWith('\t')) throw new FramingError(400, 'obs-fold');
    const i = line.indexOf(':');
    if (i <= 0) throw new FramingError(400, 'bad-header-line');
    const name = line.slice(0, i);
    if (!TOKEN.test(name)) throw new FramingError(400, 'bad-header-name');
    const value = line.slice(i + 1).replace(/^[ \t]+|[ \t]+$/g, '');
    // eslint-disable-next-line no-control-regex -- the relay must reject control characters in header values
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) throw new FramingError(400, 'bad-header-value');
    headers.push([name.toLowerCase(), value]);
  }
  const all = (n: string) => headers.filter(([k]) => k === n).map(([, v]) => v);
  const cl = all('content-length');
  const te = all('transfer-encoding');
  if (cl.length > 1) throw new FramingError(400, 'duplicate-content-length');
  if (cl.length && te.length) throw new FramingError(400, 'cl-and-te');
  if (te.length > 1 || (te.length === 1 && te[0]!.toLowerCase() !== 'chunked')) throw new FramingError(400, 'unsupported-transfer-encoding');
  if (all('upgrade').length || all('http2-settings').length) throw new FramingError(400, 'upgrade-refused');
  if (all('host').length !== 1) throw new FramingError(400, 'host-header-count');
  if (all('expect').length) throw new FramingError(417, 'expect-refused');
  const conn = all('connection').join(',').toLowerCase();
  const close = conn.split(',').map((s) => s.trim()).includes('close');
  let pos = end + 4;
  let body: Buffer;
  if (te.length) {
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const le = buf.indexOf('\r\n', pos);
      if (le < 0) { if (buf.length - pos > 64) throw new FramingError(400, 'bad-chunk-size'); return undefined; }
      const sizeLine = buf.subarray(pos, le).toString('latin1');
      if (!/^[0-9a-fA-F]{1,8}$/.test(sizeLine)) throw new FramingError(400, 'bad-chunk-size');
      const size = parseInt(sizeLine, 16);
      if (size === 0) {
        if (buf.length < le + 4) return undefined;
        if (buf.subarray(le + 2, le + 4).toString('latin1') !== '\r\n') throw new FramingError(400, 'trailers-refused');
        pos = le + 4;
        break;
      }
      total += size;
      if (total > maxBody) throw new FramingError(413, 'body-too-large');
      if (buf.length < le + 2 + size + 2) return undefined;
      parts.push(buf.subarray(le + 2, le + 2 + size));
      if (buf.subarray(le + 2 + size, le + 4 + size).toString('latin1') !== '\r\n') throw new FramingError(400, 'bad-chunk-terminator');
      pos = le + 4 + size;
    }
    body = Buffer.concat(parts);
  } else if (cl.length) {
    if (!/^\d{1,10}$/.test(cl[0]!)) throw new FramingError(400, 'bad-content-length');
    const n = Number(cl[0]);
    if (n > maxBody) throw new FramingError(413, 'body-too-large');
    if (buf.length < pos + n) return undefined;
    body = buf.subarray(pos, pos + n);
    pos += n;
  } else {
    body = Buffer.alloc(0);
  }
  return { req: { method, target, headers, body: Buffer.from(body), close }, used: pos };
}

function refuse(sock: Socket, status: number, reason: string): void {
  const body = JSON.stringify({ error: 'relay-refused', reason });
  sock.end(`HTTP/1.1 ${status} Refused\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

export function startRelay(o: RelayOptions): Server {
  rmSync(o.socketPath, { force: true });
  const up = new URL(o.upstream);
  const server = createServer((sock) => {
    if (o.connLimit.count >= o.connLimit.max) {
      o.log({ relay: o.name, inst: o.inst, decision: 'refused', reason: 'connection-limit' });
      refuse(sock, 503, 'connection-limit');
      sock.on('error', () => {});
      return;
    }
    o.connLimit.count++;
    let counted = true;
    const release = () => { if (counted) { counted = false; o.connLimit.count--; } };
    sock.on('close', release);
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    let busy = false;
    let closed = false;
    const headerTimer = setTimeout(() => { if (!busy) { closed = true; refuse(sock, 408, 'header-timeout'); } }, 30_000);
    const pump = async (): Promise<void> => {
      if (busy || closed) return;
      busy = true;
      try {
        for (;;) {
          let parsed;
          try {
            parsed = parseRequest(buf, o.maxHeaderBytes, o.maxBodyBytes);
          } catch (e) {
            const fe = e as FramingError;
            o.log({ relay: o.name, inst: o.inst, decision: 'refused', reason: fe.reason ?? String(e) });
            closed = true;
            refuse(sock, fe.status ?? 400, fe.reason ?? 'parse-error');
            return;
          }
          if (!parsed) return;
          buf = buf.subarray(parsed.used);
          const { req } = parsed;
          const path = req.target;
          const allowed = o.allow.some((r) => r.method === req.method && r.path.test(path.split('?')[0]!));
          if (!allowed) {
            o.log({ relay: o.name, inst: o.inst, decision: 'refused', reason: 'not-allowlisted', method: req.method, path });
            closed = true;
            refuse(sock, 403, 'not-allowlisted');
            return;
          }
          // Credential headers (review L1): at most one of each, never both kinds, only the upstream's own kind forwarded.
          const nAuth = req.headers.filter(([k]) => k === 'authorization').length;
          const nSess = req.headers.filter(([k]) => k === CREDENTIAL_HEADER).length;
          if (nAuth > 1 || nSess > 1 || (nAuth && nSess)) {
            o.log({ relay: o.name, inst: o.inst, decision: 'refused', reason: 'credential-header-ambiguous', method: req.method, path });
            closed = true;
            refuse(sock, 400, 'credential-header-ambiguous');
            return;
          }
          const dropCred = (k: string) => (k === 'authorization' || k === CREDENTIAL_HEADER) && k !== o.credHeader;
          const stripped = req.headers.filter(([k]) => STRIP(k) || dropCred(k)).map(([k]) => k);
          const fwd: Record<string, string | string[]> = {};
          for (const [k, v] of req.headers) {
            if (STRIP(k) || HOP.has(k) || dropCred(k)) continue;
            fwd[k] = fwd[k] === undefined ? v : ([] as string[]).concat(fwd[k]!, v);
          }
          fwd[STAMP_HEADER] = makeStamp(o.key, o.inst, req.method, path, req.body);
          fwd['content-length'] = String(req.body.length);
          fwd.host = up.host;
          fwd.connection = 'close';
          o.log({ relay: o.name, inst: o.inst, decision: 'forwarded', method: req.method, path, bodyBytes: req.body.length, stripped });
          await new Promise<void>((resolve) => {
            const ureq = (up.protocol === 'https:' ? httpsRequest : httpRequest)({ host: up.hostname, port: up.port, method: req.method, path, headers: fwd, timeout: o.responseTimeoutMs ?? 600_000, ...(up.protocol === 'https:' ? { ...o.tls, agent: false } : {}) }, (ures) => {
              const lines = [`HTTP/1.1 ${ures.statusCode} ${ures.statusMessage ?? ''}`];
              for (let i = 0; i < ures.rawHeaders.length; i += 2) {
                const k = ures.rawHeaders[i]!;
                if (HOP.has(k.toLowerCase())) continue;
                lines.push(`${k}: ${ures.rawHeaders[i + 1]}`);
              }
              const noBody = req.method === 'HEAD' || ures.statusCode === 204 || ures.statusCode === 304;
              if (!noBody) lines.push('transfer-encoding: chunked');
              lines.push(`connection: ${req.close ? 'close' : 'keep-alive'}`);
              sock.write(lines.join('\r\n') + '\r\n\r\n');
              ures.on('data', (c: Buffer) => { if (!noBody && c.length) { sock.write(`${c.length.toString(16)}\r\n`); sock.write(c); sock.write('\r\n'); } });
              ures.on('end', () => { if (!noBody) sock.write('0\r\n\r\n'); resolve(); });
              ures.on('error', () => { closed = true; sock.destroy(); resolve(); });
            });
            ureq.on('timeout', () => ureq.destroy(new Error('upstream-timeout')));
            ureq.on('error', (err) => {
              o.log({ relay: o.name, inst: o.inst, decision: 'upstream-error', error: String(err.message) });
              closed = true;
              refuse(sock, 502, 'upstream-error');
              resolve();
            });
            ureq.end(req.body);
          });
          if (req.close || closed) { closed = true; sock.end(); return; }
        }
      } finally {
        busy = false;
      }
    };
    sock.on('data', (d: Buffer) => {
      clearTimeout(headerTimer);
      if (closed) return;
      buf = Buffer.concat([buf, d]);
      if (buf.length > (o.maxBodyBytes ?? 8 * 1024 * 1024) + 64 * 1024) { closed = true; refuse(sock, 413, 'buffer-limit'); return; }
      void pump();
    });
  });
  server.listen(o.socketPath, () => chmodSync(o.socketPath, 0o666));
  return server;
}

export const MODEL_ALLOW: AllowRule[] = [
  { method: 'POST', path: /^\/v1\/chat\/completions$/ },
  { method: 'GET', path: /^\/v1\/models$/ },
];
export const dpAllow = (inst: string): AllowRule[] => ['POST', 'GET', 'DELETE'].map((method) => ({ method, path: new RegExp(`^/mcp/${inst}(/[A-Za-z0-9_-]+)?$`) }));
export const PKG_ALLOW: AllowRule[] = [{ method: 'GET', path: /^\/[A-Za-z0-9@%._/-]*$/ }];
