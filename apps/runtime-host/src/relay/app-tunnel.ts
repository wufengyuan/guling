// Spec 051: the app tunnel of one personal / authoring instance. The sandbox has no network; its forwarder dials OUT to
// `up/app.sock` (this process listens) and keeps a few idle connections. A plugin-app request from the server takes one
// idle connection, writes exactly one HTTP/1.1 request with `Connection: close` to the kernel's web server inside the
// sandbox (plugin Host routes) and reads the response under fixed caps. Nothing is logged but sizes and outcomes.
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';

export interface AppRequest {
  method: string;
  /** Absolute path with query, e.g. `/pipeline/api/run?x=1`. */
  path: string;
  headers: Record<string, string>;
  body: Buffer;
}
export interface AppResponse {
  status: number;
  headers: [string, string][];
  body: Buffer;
}

export class AppTunnelError extends Error {
  readonly code: 'no-tunnel' | 'timeout' | 'too-large' | 'bad-response' | 'invalid' | 'busy';
  constructor(code: AppTunnelError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export const APP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
/** A path the request line can carry verbatim: absolute, printable ASCII without spaces, bounded. */
export const APP_PATH = /^\/(?!\/)[\x21-\x7e]{0,2046}$/;
const HEADER_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const HEADER_VALUE = /^[\x20-\x7e]{0,1024}$/;

export interface AppTunnelOptions {
  /** `<instance>/up/app.sock`. */
  path: string;
  /** Idle connections kept (more are closed at once). Default 4, like the forwarder. */
  maxIdle?: number;
  /** Waiting for an idle connection (the forwarder redials after each use). Default 3 s. */
  waitMs?: number;
  /** Requests in flight per instance, waiting ones included (security review M3). Default 4. */
  maxInFlight?: number;
  log?: (e: Record<string, unknown>) => void;
}

export class AppTunnel {
  private readonly o: Required<Omit<AppTunnelOptions, 'log'>> & { log: (e: Record<string, unknown>) => void };
  private server: Server | undefined;
  private readonly idle: Socket[] = [];
  private readonly waiting: ((s: Socket) => void)[] = [];
  private readonly all = new Set<Socket>();
  private inFlight = 0;

  constructor(o: AppTunnelOptions) {
    this.o = { maxIdle: 4, waitMs: 3_000, maxInFlight: 4, log: () => undefined, ...o };
  }

  async start(): Promise<void> {
    removeSocket(this.o.path);
    const server = createServer((sock) => this.accept(sock));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.o.path, () => resolve());
    });
    // 0666: the sandbox runs as uid 65534 and must be able to connect (like the relay sockets).
    chmodSync(this.o.path, 0o666);
    this.server = server;
  }

  async close(): Promise<void> {
    for (const s of this.all) s.destroy();
    this.idle.length = 0;
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) await new Promise<void>((r) => server.close(() => r()));
    removeSocket(this.o.path);
  }

  /** Idle connections currently held (tests, health). */
  idleCount(): number {
    return this.idle.length;
  }

  private accept(sock: Socket): void {
    sock.on('error', () => undefined);
    const next = this.waiting.shift();
    if (next !== undefined) {
      this.all.add(sock);
      sock.once('close', () => this.all.delete(sock));
      return next(sock);
    }
    if (this.idle.length >= this.o.maxIdle) {
      sock.destroy();
      return;
    }
    this.all.add(sock);
    this.idle.push(sock);
    // Bytes from the sandbox before a request was written are a protocol violation: drop the connection.
    const early = () => sock.destroy();
    sock.once('data', early);
    sock.once('close', () => {
      this.all.delete(sock);
      const i = this.idle.indexOf(sock);
      if (i !== -1) this.idle.splice(i, 1);
    });
    (sock as Socket & { guling_early?: () => void }).guling_early = early;
  }

  private take(): Promise<Socket> {
    for (;;) {
      const s = this.idle.shift();
      if (s === undefined) break;
      if (s.destroyed) continue;
      const early = (s as Socket & { guling_early?: () => void }).guling_early;
      if (early !== undefined) s.off('data', early);
      return Promise.resolve(s);
    }
    return new Promise<Socket>((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(got);
        if (i !== -1) this.waiting.splice(i, 1);
        reject(new AppTunnelError('no-tunnel', 'no tunnel connection'));
      }, this.o.waitMs);
      timer.unref();
      const got = (s: Socket) => {
        clearTimeout(timer);
        resolve(s);
      };
      this.waiting.push(got);
    });
  }

  /** One request through the tunnel. Caps: response headers 64 KiB (node), body `maxBytes`, whole exchange `timeoutMs`. */
  async request(r: AppRequest, limits: { maxBytes: number; timeoutMs: number }): Promise<AppResponse> {
    if (!(APP_METHODS as readonly string[]).includes(r.method) || !APP_PATH.test(r.path)) throw new AppTunnelError('invalid', 'invalid request');
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers)) {
      if (!HEADER_NAME.test(k) || !HEADER_VALUE.test(v)) throw new AppTunnelError('invalid', 'invalid header');
      headers[k] = v;
    }
    if (this.server === undefined) throw new AppTunnelError('no-tunnel', 'tunnel closed');
    if (this.inFlight >= this.o.maxInFlight) throw new AppTunnelError('busy', 'too many requests in flight');
    this.inFlight++;
    try {
      return await this.exchange(r, headers, limits);
    } finally {
      this.inFlight--;
    }
  }

  private async exchange(r: AppRequest, headers: Record<string, string>, limits: { maxBytes: number; timeoutMs: number }): Promise<AppResponse> {
    const sock = await this.take();
    return new Promise<AppResponse>((resolve, reject) => {
      let settled = false;
      const done = (error: AppTunnelError | undefined, value?: AppResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        if (error !== undefined) reject(error);
        else resolve(value!);
      };
      const timer = setTimeout(() => done(new AppTunnelError('timeout', 'tunnel timeout')), limits.timeoutMs);
      timer.unref();
      const req = httpRequest(
        {
          createConnection: () => sock,
          method: r.method,
          path: r.path,
          headers: { ...headers, host: '127.0.0.1', connection: 'close', 'content-length': String(r.body.length) },
          maxHeaderSize: 64 * 1024,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > limits.maxBytes) return done(new AppTunnelError('too-large', 'response too large'));
            chunks.push(c);
          });
          res.on('end', () => {
            const out: [string, string][] = [];
            for (let i = 0; i < res.rawHeaders.length; i += 2) out.push([res.rawHeaders[i]!.toLowerCase(), res.rawHeaders[i + 1]!]);
            done(undefined, { status: res.statusCode ?? 502, headers: out, body: Buffer.concat(chunks) });
          });
          res.on('error', () => done(new AppTunnelError('bad-response', 'response error')));
        },
      );
      req.on('error', () => done(new AppTunnelError('bad-response', 'no response')));
      req.end(r.body);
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
