// Streamable HTTP bridge to one data MCP server inside its data sandbox (spec 046 design 4.3–4.6, AC2, AC4–AC9). Same public
// interface as the stdio bridge. Every exchange takes one fresh tunnel connection (the runner-owned Unix socket the sandbox's
// data-init dials into, spliced inside the sandbox to the server's loopback port) and carries exactly one HTTP/1.1 request
// (`Connection: close`) through `node:http` with a TunnelAgent whose only connection is that tunnel: no host, no name
// resolution, no TCP connection by the runner, ever (security H1: never `agent: false`). Fixed request headers, never a
// credential. Every response's raw header block (1xx and 3xx included) and trailers are checked for credential echoes before
// anything else; any 3xx is refused without reading `Location`; bodies are identity-encoded JSON or a bounded SSE stream
// (≤ 1 MiB raw, ≤ 256 events); server-initiated requests are answered -32601; the session id lives only in this object; a
// changed or lost session stops the sandbox (never a transparent re-initialize or a retried call). Refusals map to the
// existing error codes; the reason is logged as a fixed label only (never a header value, body, message or raw packet).
import { Agent, request, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { credentialEchoes, dataPlugins } from '@guling/core';
import { BridgeError, PROTOCOL_VERSION, toBridgedResult, type BridgeErrorCode, type BridgedResult } from './stdio-bridge.ts';

const stringsOf = dataPlugins.stringsOf;
const EchoWalkLimitError = dataPlugins.EchoWalkLimitError;

export const HTTP_LIMITS = {
  requestBodyBytes: 128 * 1024,
  headerBytes: 16 * 1024,
  headerFields: 64,
  informational: 8,
  /** JSON body or the whole SSE stream (raw bytes) — the stdio line cap. */
  bodyBytes: 1024 * 1024,
  sseEvents: 256,
  serverRequestsPerStream: 8,
  errorBodyCheckBytes: 64 * 1024,
  notifyBodyBytes: 4 * 1024,
  rawPacketCheckBytes: 16 * 1024,
  /** The last raw bytes read from the tunnel, kept for the echo check of a refusal (security review L2). */
  rawTapBytes: 64 * 1024,
  tunnelWaitMs: 2_000,
  headersMs: 10_000,
  initializeMs: 20_000,
  notifyMs: 5_000,
  cancelMs: 2_000,
} as const;

/** The version requested (the stdio bridge's constant) and the one older version a server may fall back to (coordinator decision 3). */
export const HTTP_PROTOCOL_VERSIONS = [PROTOCOL_VERSION, '2025-03-26'] as const;
const SESSION_ID = /^[\x21-\x7E]{1,128}$/;
const SERVER_REQUEST_ID = /^[\x20-\x7E]{1,128}$/;

/** Fixed refusal labels of `data.http-refused` (design 4.6; `body-limit` added in implementation for an over-size JSON or notification body). */
export const REFUSAL_REASONS = ['redirect', 'status', 'content-type', 'encoding', 'utf8', 'header-limit', 'informational', 'trailers', 'upgrade', 'closed-early', 'parse', 'header-overflow', 'reset', 'timeout', 'other', 'batch', 'id-mismatch', 'server-request-id', 'sse-limit', 'sse-ended', 'server-requests', 'protocol-version', 'session-id', 'request-too-large', 'body-limit'] as const;
export type RefusalReason = (typeof REFUSAL_REASONS)[number];

/** A refusal of the HTTP layer: an existing bridge error code plus a fixed reason label (logged, never returned). */
export class HttpRefused extends BridgeError {
  readonly reason: RefusalReason;
  constructor(code: BridgeErrorCode, reason: RefusalReason) {
    super(code);
    this.reason = reason;
  }
}

/** Security M2: an error of `node:http` or the socket → a fixed label, judged by `err.code` only (never its message). */
export function reasonOf(err: unknown): RefusalReason {
  const code = err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (typeof code !== 'string') return 'other';
  if (code === 'HPE_HEADER_OVERFLOW') return 'header-overflow';
  if (code.startsWith('HPE_')) return 'parse';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'reset';
  if (code === 'ERR_STREAM_PREMATURE_CLOSE') return 'closed-early';
  return 'other';
}

/**
 * The only way the bridge's requests get a connection (security H1): an Agent whose `createConnection` returns the one tunnel
 * connection it was built with, once. A second call throws. No keep-alive, one socket.
 */
export class TunnelAgent extends Agent {
  private socket: Socket | undefined;
  constructor(socket: Socket) {
    super({ keepAlive: false, maxSockets: 1 });
    this.socket = socket;
  }

  override createConnection(): Socket {
    const s = this.socket;
    this.socket = undefined;
    if (s === undefined) throw new Error('tunnel connection already used');
    return s;
  }
}

/** SSE parsing per the specification (`data:` lines joined with `\n`, blank line dispatches, `:` comments; `event:`, `id:`, `retry:` ignored). */
export class SseReader {
  private pending = '';
  private data: string[] = [];

  /** Feeds decoded text; returns the data of every event completed by it (empty-data events are not returned). */
  push(text: string): string[] {
    const out: string[] = [];
    const s = this.pending + text;
    let i = 0;
    const eol = /\r\n|\r|\n/g;
    for (;;) {
      eol.lastIndex = i;
      const m = eol.exec(s);
      if (m === null) break;
      // A CR at the very end may be the first half of a CRLF split across chunks.
      if (m[0] === '\r' && m.index === s.length - 1) break;
      this.line(s.slice(i, m.index), out);
      i = m.index + m[0].length;
    }
    this.pending = s.slice(i);
    return out;
  }

  private line(l: string, out: string[]): void {
    if (l === '') {
      const data = this.data.join('\n');
      this.data = [];
      if (data !== '') out.push(data);
      return;
    }
    if (l.startsWith(':')) return;
    const c = l.indexOf(':');
    const field = c < 0 ? l : l.slice(0, c);
    let value = c < 0 ? '' : l.slice(c + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value);
  }
}

export interface TunnelSource {
  take(timeoutMs: number): Promise<Socket>;
}

export interface HttpBridgeOptions {
  tunnel: TunnelSource;
  endpoint: { port: number; path: string };
  secrets: () => readonly Buffer[];
  concurrency?: number;
  timeoutMs?: number;
  onLeak: (where: 'call' | 'tools' | 'error') => void;
  /** The session changed or was lost: the manager stops the sandbox (`session-lost`). */
  onSessionLost: () => void;
  log: (event: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

type Where = 'call' | 'tools' | 'error';
interface Exchange {
  /** `request`: a JSON-RPC request awaiting its response; `notify`: a notification or an answer (202 / 200 / 204, small body). */
  kind: 'request' | 'notify';
  where: Where;
  /** Absolute times (ms). */
  headersBy: number;
  deadline: number;
  /** Notify only: read at most 4 KiB, check it, then stop (true) instead of refusing a larger body (false). */
  truncate?: boolean;
}
interface Response {
  status: number;
  /** The response message (JSON body or the SSE event carrying this request's id). */
  message?: Record<string, unknown>;
  /** The raw JSON text of that message (for `structuredContentText`). */
  messageText?: string;
  sessionIds: string[];
}

/**
 * Raw bytes as matched by the echo check (security review L2): the latin1 text (one character per byte, as Node decodes
 * header bytes) and the UTF-8 decoding (so a non-ASCII credential is found verbatim). `latin1` is already a latin1 text.
 */
const rawForms = (latin1: string): string[] => (latin1 === '' ? [] : [latin1, Buffer.from(latin1, 'latin1').toString('utf8')]);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const blockOf = (statusLine: string, raw: readonly string[]): string => {
  let out = `${statusLine}\r\n`;
  for (let i = 0; i + 1 < raw.length; i += 2) out += `${raw[i]}: ${raw[i + 1]}\r\n`;
  return out;
};
const valuesOf = (raw: readonly string[], name: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i]!.toLowerCase() === name) out.push(raw[i + 1]!);
  return out;
};

export class HttpBridge {
  private readonly o: HttpBridgeOptions;
  private readonly concurrency: number;
  private readonly timeoutMs: number;
  private nextId = 1;
  private inFlight = 0;
  private closed = false;
  private initialized = false;
  /** Only ever in memory (AC7): never logged, reported or returned. */
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;

  constructor(o: HttpBridgeOptions) {
    this.o = o;
    this.concurrency = o.concurrency ?? 4;
    this.timeoutMs = o.timeoutMs ?? 30_000;
  }

  get busy(): number {
    return this.inFlight;
  }

  close(): void {
    this.closed = true;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private refuse(code: BridgeErrorCode, reason: RefusalReason): HttpRefused {
    this.o.log('data.http-refused', { reason });
    return new HttpRefused(code, reason);
  }

  /** The echo check over raw texts and decoded values; a hit reports the leak and throws `credential-leak`. */
  private checkEcho(strings: readonly string[], decoded: readonly unknown[], where: Where): void {
    const secrets = this.o.secrets();
    if (secrets.length === 0) return;
    let echoed: boolean;
    try {
      echoed = credentialEchoes([...strings, ...decoded.flatMap((d) => [...stringsOf(d)])], secrets);
    } catch (error) {
      if (error instanceof EchoWalkLimitError) throw new BridgeError('bad-output');
      throw error;
    }
    if (echoed) {
      this.o.onLeak(where);
      throw new BridgeError('credential-leak');
    }
  }

  /** Fixed request headers, in this order (AC8). */
  private headersFor(body: string): Record<string, string> {
    return {
      Host: `127.0.0.1:${this.o.endpoint.port}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Accept-Encoding': 'identity',
      'Content-Length': String(Buffer.byteLength(body)),
      Connection: 'close',
      ...(this.protocolVersion === undefined ? {} : { 'MCP-Protocol-Version': this.protocolVersion }),
      ...(this.sessionId === undefined ? {} : { 'Mcp-Session-Id': this.sessionId }),
    };
  }

  /** A changed session id (or one appearing for a stateless server) on any response after `initialize`: the session is lost. */
  private sessionProblem(ids: readonly string[]): boolean {
    if (!this.initialized) return false;
    return ids.some((id) => id !== this.sessionId);
  }

  private lost(): HttpRefused {
    this.o.log('data.http-session-lost', {});
    this.closed = true;
    this.o.onSessionLost();
    return this.refuse('sandbox-not-ready', 'session-id');
  }

  /** One HTTP exchange over one fresh tunnel connection. */
  private async exchange(message: Record<string, unknown>, x: Exchange): Promise<Response> {
    if (this.closed) throw new BridgeError('sandbox-not-ready');
    const body = JSON.stringify(message);
    if (Buffer.byteLength(body) > HTTP_LIMITS.requestBodyBytes) throw this.refuse('bad-output', 'request-too-large');
    const waitFor = Math.min(HTTP_LIMITS.tunnelWaitMs, x.deadline - this.now());
    if (waitFor <= 0) throw this.refuse('call-timeout', 'timeout');
    let socket: Socket;
    try {
      socket = await this.o.tunnel.take(waitFor);
    } catch {
      throw new BridgeError('sandbox-not-ready');
    }
    const expectId = message.id;
    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let gotResponse = false;
      const timers: NodeJS.Timeout[] = [];
      // Answers to server requests: each resolves to its error (or undefined) — never an unhandled rejection.
      const pendingReplies: Promise<Error | undefined>[] = [];
      const settle = (error: Error | undefined, value?: Response) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        socket.destroy();
        req.destroy();
        if (error !== undefined) return reject(error);
        // Answers to server requests finish (or fail) before the response is handed back (their own echo checks included).
        void Promise.all(pendingReplies).then((errors) => {
          const failed = errors.find((e) => e !== undefined);
          if (failed !== undefined) reject(failed);
          else resolve(value!);
        });
      };
      // Security review L2: what was received so far — the last raw bytes off the tunnel (the start of a malformed header
      // block split over packets included), the body bytes and the decoded events — is echo-checked before any refusal.
      const tapped: Buffer[] = [];
      let tappedBytes = 0;
      const chunks: Buffer[] = [];
      const decoded: unknown[] = [];
      const raw = () => Buffer.concat(chunks).toString('latin1');
      const received = (packet?: Buffer): string[] => [...rawForms(Buffer.concat(tapped).toString('latin1')), ...rawForms(raw()), ...(packet === undefined ? [] : rawForms(packet.toString('latin1')))];
      const fail = (code: BridgeErrorCode, reason: RefusalReason, packet?: Buffer) => {
        if (settled) return;
        if (!guarded(() => this.checkEcho(received(packet), decoded, x.where))) return;
        settle(this.refuse(code, reason));
      };
      /** Runs a check that may throw a bridge error (echo, session) and settles with it. */
      const guarded = (fn: () => void): boolean => {
        try {
          fn();
          return true;
        } catch (error) {
          settle(error instanceof Error ? error : new BridgeError('bad-output'));
          return false;
        }
      };
      const timeout = () => fail('call-timeout', 'timeout');
      timers.push(setTimeout(timeout, Math.max(0, x.deadline - this.now())));
      const headersTimer = setTimeout(timeout, Math.max(0, Math.min(x.headersBy, x.deadline) - this.now()));
      timers.push(headersTimer);

      // Security H1: the only connection is the tunnel; no host / hostname / port / socketPath / lookup option, never `agent: false`.
      const req = request({ method: 'POST', path: this.o.endpoint.path, headers: this.headersFor(body), agent: new TunnelAgent(socket), maxHeaderSize: HTTP_LIMITS.headerBytes, insecureHTTPParser: false, setHost: false });
      // Added after node:http's own listener (the `socket` event follows it): a sliding window of the last raw bytes.
      req.once('socket', (s: Socket) =>
        s.on('data', (c: Buffer) => {
          tapped.push(c);
          tappedBytes += c.length;
          while (tapped.length > 1 && tappedBytes - tapped[0]!.length >= HTTP_LIMITS.rawTapBytes) tappedBytes -= tapped.shift()!.length;
        }),
      );
      // Every header is kept for the echo check (the 16 KiB cap bounds them); more than 64 fields is refused below.
      req.maxHeadersCount = 0;
      let informational = 0;
      req.on('information', (info) => {
        // Security L1: the echo check comes before acting on any response.
        if (!guarded(() => this.checkEcho(rawForms(blockOf(`HTTP/${info.httpVersion} ${info.statusCode} ${info.statusMessage}`, info.rawHeaders)), [], x.where))) return;
        if (++informational > HTTP_LIMITS.informational) return fail('bad-output', 'informational');
        if (info.rawHeaders.length / 2 > HTTP_LIMITS.headerFields) return fail('bad-output', 'header-limit');
      });
      req.on('error', (err: Error & { rawPacket?: unknown }) => {
        if (settled) return;
        // Security M2: a parse error's raw packet (the packet being parsed, first 16 KiB) is checked with the earlier raw
        // bytes (security review L2) before the refusal; never logged.
        fail('bad-output', reasonOf(err), Buffer.isBuffer(err.rawPacket) ? err.rawPacket.subarray(0, HTTP_LIMITS.rawPacketCheckBytes) : undefined);
      });
      // Security L2: a 101 is never followed — the socket is destroyed; its header block and any bytes after it are
      // echo-checked first (security review L2), then refused as `upgrade`. No `connect` listener (never a CONNECT request).
      req.on('upgrade', (res: IncomingMessage, s: Socket, head: Buffer) => {
        gotResponse = true;
        s.destroy();
        if (settled) return;
        if (!guarded(() => this.checkEcho([...rawForms(blockOf(`HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}`, res.rawHeaders)), ...rawForms(head.toString('latin1'))], [], x.where))) return;
        fail('bad-output', 'upgrade');
      });
      req.on('close', () => {
        if (!gotResponse) fail('bad-output', 'closed-early');
      });
      req.on('response', (res: IncomingMessage) => {
        gotResponse = true;
        clearTimeout(headersTimer);
        if (settled) return void res.destroy();
        const headerBlock = blockOf(`HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}`, res.rawHeaders);
        if (!guarded(() => this.checkEcho(rawForms(headerBlock), [], x.where))) return;
        if (res.rawHeaders.length / 2 > HTTP_LIMITS.headerFields) return fail('bad-output', 'header-limit');
        const status = res.statusCode ?? 0;
        const sessionIds = valuesOf(res.rawHeaders, 'mcp-session-id');
        // Never reads Location (spec decision 5).
        if (status >= 300 && status < 400) return fail('bad-output', 'redirect');
        if (this.sessionProblem(sessionIds)) return settle(this.lost());
        let size = 0;
        const trailersOk = (): boolean => {
          if (res.rawTrailers.length === 0) return true;
          if (!guarded(() => this.checkEcho(rawForms(blockOf('trailers', res.rawTrailers)), [], x.where))) return false;
          fail('bad-output', 'trailers');
          return false;
        };
        res.on('error', (err) => fail('bad-output', reasonOf(err)));
        res.on('aborted', () => fail('bad-output', 'reset'));
        if (status < 200 || status >= 300) {
          // Non-2xx: the first 64 KiB are checked, never forwarded.
          const done = () => {
            if (settled || !guarded(() => this.checkEcho(rawForms(raw()), [], x.where))) return;
            if (status === 404 && this.sessionId !== undefined) return settle(this.lost());
            // A notification or answer refused (an `initialized` refusal fails the start); a cancellation is ignored anyway.
            if (x.kind === 'notify' && x.truncate !== true) return fail('bad-output', 'status');
            settle(undefined, { status, sessionIds });
          };
          res.on('data', (c: Buffer) => {
            if (settled) return;
            chunks.push(c);
            size += c.length;
            if (size >= HTTP_LIMITS.errorBodyCheckBytes) {
              chunks.splice(0, chunks.length, Buffer.concat(chunks).subarray(0, HTTP_LIMITS.errorBodyCheckBytes));
              done();
            }
          });
          res.on('end', () => !settled && trailersOk() && done());
          res.on('close', () => done());
          return;
        }
        if (x.kind === 'notify') {
          if (status !== 200 && status !== 202 && status !== 204) return fail('bad-output', 'status');
          const done = () => !settled && guarded(() => this.checkEcho(rawForms(raw()), [], x.where)) && settle(undefined, { status, sessionIds });
          res.on('data', (c: Buffer) => {
            if (settled) return;
            chunks.push(c);
            size += c.length;
            if (size > HTTP_LIMITS.notifyBodyBytes) {
              chunks.splice(0, chunks.length, Buffer.concat(chunks).subarray(0, HTTP_LIMITS.notifyBodyBytes));
              if (!guarded(() => this.checkEcho(rawForms(raw()), [], x.where))) return;
              if (x.truncate === true) settle(undefined, { status, sessionIds });
              else fail('result-too-large', 'body-limit');
            }
          });
          res.on('end', () => !settled && trailersOk() && done());
          res.on('close', () => done());
          return;
        }
        if (status !== 200) return fail('bad-output', 'status');
        const encoding = res.headers['content-encoding'];
        if (encoding !== undefined && String(encoding).trim().toLowerCase() !== 'identity') return fail('bad-output', 'encoding');
        const [type, ...params] = String(res.headers['content-type'] ?? '').split(';').map((p) => p.trim().toLowerCase());
        if ((type !== 'application/json' && type !== 'text/event-stream') || params.some((p) => p.replace(/\s+/g, '') !== 'charset=utf-8')) return fail('bad-output', 'content-type');
        const decoder = new TextDecoder('utf-8', { fatal: true });
        if (type === 'application/json') {
          res.on('data', (c: Buffer) => {
            if (settled) return;
            chunks.push(c);
            size += c.length;
            if (size > HTTP_LIMITS.bodyBytes) fail('result-too-large', 'body-limit');
          });
          res.on('end', () => {
            if (settled || !trailersOk()) return;
            let text: string;
            try {
              text = decoder.decode(Buffer.concat(chunks));
            } catch {
              return fail('bad-output', 'utf8');
            }
            let msg: unknown;
            try {
              msg = JSON.parse(text);
            } catch {
              return fail('bad-output', 'parse');
            }
            if (!guarded(() => this.checkEcho([...rawForms(raw()), text], [msg], x.where))) return;
            if (Array.isArray(msg)) return fail('bad-output', 'batch');
            if (!isObj(msg) || msg.id !== expectId || (msg.result === undefined && msg.error === undefined)) return fail('bad-output', 'id-mismatch');
            settle(undefined, { status, message: msg, messageText: text, sessionIds });
          });
          res.on('close', () => fail('bad-output', 'reset'));
          return;
        }
        // SSE (design 4.4): bounded, no resumption; the response for this request ends the reading.
        const reader = new SseReader();
        let events = 0;
        let serverRequests = 0;
        const onEvent = (data: string): boolean => {
          if (++events > HTTP_LIMITS.sseEvents) return void fail('bad-output', 'sse-limit'), false;
          let msg: unknown;
          try {
            msg = JSON.parse(data);
          } catch {
            return void fail('bad-output', 'parse'), false;
          }
          decoded.push(msg);
          if (Array.isArray(msg)) return void fail('bad-output', 'batch'), false;
          if (!isObj(msg)) return void fail('bad-output', 'parse'), false;
          if (typeof msg.method === 'string') {
            if (msg.id === undefined) return true; // a notification: dropped
            const id = msg.id;
            if (!((typeof id === 'number' && Number.isSafeInteger(id)) || (typeof id === 'string' && SERVER_REQUEST_ID.test(id)))) return void fail('bad-output', 'server-request-id'), false;
            if (++serverRequests > HTTP_LIMITS.serverRequestsPerStream) return void fail('bad-output', 'server-requests'), false;
            // Answered like the stdio bridge (-32601), by a separate POST within this call's deadline (security L4).
            const replyBy = Math.min(this.now() + HTTP_LIMITS.notifyMs, x.deadline);
            if (replyBy > this.now()) pendingReplies.push(this.exchange({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not supported' } }, { kind: 'notify', where: x.where, headersBy: replyBy, deadline: replyBy }).then(() => undefined, (e: unknown) => (e instanceof Error ? e : new BridgeError('bad-output'))));
            return true;
          }
          if (msg.id !== expectId || (msg.result === undefined && msg.error === undefined)) return void fail('bad-output', 'id-mismatch'), false;
          if (!guarded(() => this.checkEcho(rawForms(raw()), decoded, x.where))) return false;
          settle(undefined, { status, message: msg, messageText: data, sessionIds });
          return false;
        };
        res.on('data', (c: Buffer) => {
          if (settled) return;
          chunks.push(c);
          size += c.length;
          if (size > HTTP_LIMITS.bodyBytes) return fail('result-too-large', 'sse-limit');
          let text: string;
          try {
            text = decoder.decode(c, { stream: true });
          } catch {
            return fail('bad-output', 'utf8');
          }
          for (const data of reader.push(text)) if (!onEvent(data)) return;
        });
        res.on('end', () => {
          if (settled) return;
          if (!trailersOk()) return;
          try {
            decoder.decode();
          } catch {
            return fail('bad-output', 'utf8');
          }
          fail('bad-output', 'sse-ended');
        });
        res.on('close', () => fail('bad-output', 'sse-ended'));
      });
      req.end(body);
    });
  }

  /** Best effort after a timeout (AC9, security L4): another tunnel, ≤ 2 s, at most 4 KiB read and checked; never retried. */
  private async cancel(requestId: number, where: Where): Promise<void> {
    const by = this.now() + HTTP_LIMITS.cancelMs;
    await this.exchange({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'timeout' } }, { kind: 'notify', where, headersBy: by, deadline: by, truncate: true }).catch(() => undefined);
  }

  private async rpc(method: string, params: Record<string, unknown>, o: { where: Where; headersMs: number; deadlineMs: number }): Promise<Response> {
    const id = this.nextId++;
    const start = this.now();
    try {
      return await this.exchange({ jsonrpc: '2.0', id, method, params }, { kind: 'request', where: o.where, headersBy: start + o.headersMs, deadline: start + o.deadlineMs });
    } catch (error) {
      // Best effort, not awaited (like the stdio bridge): the caller gets its timeout at the deadline.
      if (error instanceof BridgeError && error.code === 'call-timeout' && method !== 'initialize') void this.cancel(id, o.where);
      throw error;
    }
  }

  async initialize(timeoutMs: number = HTTP_LIMITS.initializeMs): Promise<void> {
    const start = this.now();
    const r = await this.rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'guling-data-runner', version: '1' } }, { where: 'tools', headersMs: HTTP_LIMITS.headersMs, deadlineMs: timeoutMs });
    if (r.message === undefined || !isObj(r.message.result)) throw this.refuse('bad-output', 'status');
    if (r.sessionIds.length > 1 || (r.sessionIds.length === 1 && !SESSION_ID.test(r.sessionIds[0]!))) throw this.refuse('bad-output', 'session-id');
    const version = r.message.result.protocolVersion;
    if (typeof version !== 'string' || !(HTTP_PROTOCOL_VERSIONS as readonly string[]).includes(version)) throw this.refuse('bad-output', 'protocol-version');
    this.sessionId = r.sessionIds[0];
    this.protocolVersion = version;
    this.initialized = true;
    const by = Math.min(this.now() + HTTP_LIMITS.notifyMs, start + timeoutMs);
    await this.exchange({ jsonrpc: '2.0', method: 'notifications/initialized' }, { kind: 'notify', where: 'tools', headersBy: by, deadline: by });
  }

  /** `tools/list` (one page; a cursor is not followed), as the stdio bridge. */
  async listTools(): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
    const r = await this.rpc('tools/list', {}, { where: 'tools', headersMs: HTTP_LIMITS.headersMs, deadlineMs: this.timeoutMs });
    if (r.message === undefined) throw this.refuse('bad-output', 'status');
    const tools = isObj(r.message.result) && Array.isArray(r.message.result.tools) ? r.message.result.tools : undefined;
    if (tools === undefined) throw new BridgeError('bad-output');
    return tools.filter(isObj).filter((t) => typeof t.name === 'string').slice(0, 256).map((t) => ({ name: t.name as string, ...(typeof t.description === 'string' ? { description: t.description } : {}), ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}) }));
  }

  async call(tool: string, args: Record<string, unknown>, claims?: string): Promise<BridgedResult> {
    if (this.inFlight >= this.concurrency) throw new BridgeError('busy');
    this.inFlight++;
    try {
      // Security L5: a slow tool computes before sending its headers — the header wait is the whole call's deadline.
      const r = await this.rpc('tools/call', { name: tool, arguments: args, ...(claims === undefined ? {} : { _meta: { guling: { claims } } }) }, { where: 'call', headersMs: this.timeoutMs, deadlineMs: this.timeoutMs });
      if (r.message === undefined) return { content: [], isError: true, errorCode: 'server-error' };
      return toBridgedResult(r.messageText!, r.message, (raw, decoded, where) => this.checkEcho([raw], [decoded], where));
    } finally {
      this.inFlight--;
    }
  }
}
