// The runner-owned tunnel of one HTTP data sandbox (spec 046 design 4.2, AC3, security L3). A Unix socket listener in the
// sandbox's own working directory (`<work>/mcp/t.sock`, the directory bind-mounted read-only at /run/mcp); the sandbox's
// data-init dials in and keeps a few idle connections, each later carrying exactly one HTTP exchange of the runner (spliced by
// data-init to a fresh TCP connection to the server's loopback port). The runner never dials out: it only accepts. Idle
// connections are bounded, never expected to send a byte first, aged out, and a sustained storm of unsolicited dial-ins is
// reported as abuse. Security M1: legitimate dial-ins (one per taken tunnel, plus the idle pool) are never rejected by a rate
// and never counted; only unsolicited ones count — a dial-in closed because `maxIdle` idle ones are already held, and an idle
// connection that sends a byte or closes on its own (data-init never does either).
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { createServer, type Server, type Socket } from 'node:net';
import { BridgeError } from './stdio-bridge.ts';

export const TUNNEL_LIMITS = {
  /** Waiting for an idle tunnel (AC9). */
  takeMs: 2_000,
  /** An idle tunnel older than this is destroyed (data-init dials again). */
  idleMaxMs: 60_000,
  /** Unsolicited dial-ins per second; above it in each of `abuseSeconds` consecutive seconds is abuse. */
  ratePerSecond: 20,
  abuseSeconds: 10,
} as const;

export interface TunnelOptions {
  /** Idle connections held at most (concurrency + 2); extra dial-ins are closed and counted. */
  maxIdle: number;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Sustained over-rate unsolicited dial-ins (the sandbox is then stopped as `tunnel-abuse`). */
  onAbuse: () => void;
  now?: () => number;
  idleMaxMs?: number;
}

interface Idle {
  socket: Socket;
  timer: NodeJS.Timeout;
  onData: () => void;
  onClose: () => void;
}

export class Tunnel {
  readonly path: string;
  private readonly o: TunnelOptions;
  private readonly server: Server;
  private readonly idleSockets: Idle[] = [];
  private readonly waiters: { resolve: (s: Socket) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = [];
  private readonly all = new Set<Socket>();
  private closed = false;
  private second = -1;
  private inSecond = 0;
  private lastOverSecond = -2;
  private overStreak = 0;
  private abuseReported = false;
  private rejectedCount = 0;
  private unsolicitedCount = 0;
  private lastRejectLog = 0;

  constructor(path: string, o: TunnelOptions) {
    this.path = path;
    this.o = o;
    this.server = createServer((s) => this.accept(s));
  }

  /** Dial-ins closed because `maxIdle` idle ones were already held. */
  get rejected(): number {
    return this.rejectedCount;
  }

  /** Unsolicited dial-ins (rejected ones plus idle ones that sent a byte or closed on their own). */
  get unsolicited(): number {
    return this.unsolicitedCount;
  }

  get idle(): number {
    return this.idleSockets.length;
  }

  async listen(): Promise<void> {
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    rmSync(this.path, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.path, () => resolve());
    });
    // The sandbox's uid 65534 connects through the read-only bind mount.
    chmodSync(this.path, 0o666);
    // An accept failure (e.g. out of descriptors) never takes the runner down; the sandbox's calls then fail on their own.
    this.server.on('error', () => this.o.log('data.tunnel-error', {}));
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Counts one unsolicited dial-in (security L3 / M1); a storm sustained over the rate is reported once as abuse. */
  private unsolicitedDial(): void {
    this.unsolicitedCount++;
    const sec = Math.floor(this.now() / 1000);
    if (sec !== this.second) {
      this.second = sec;
      this.inSecond = 0;
    }
    this.inSecond++;
    if (this.inSecond <= TUNNEL_LIMITS.ratePerSecond) return;
    if (this.inSecond === TUNNEL_LIMITS.ratePerSecond + 1) {
      this.overStreak = this.lastOverSecond === sec - 1 ? this.overStreak + 1 : 1;
      this.lastOverSecond = sec;
      if (this.overStreak >= TUNNEL_LIMITS.abuseSeconds && !this.abuseReported) {
        this.abuseReported = true;
        this.o.log('data.tunnel-abuse', {});
        this.o.onAbuse();
      }
    }
  }

  private reject(s: Socket): void {
    s.destroy();
    if (this.closed) return;
    this.rejectedCount++;
    this.unsolicitedDial();
    const now = this.now();
    if (now - this.lastRejectLog >= 60_000) {
      this.lastRejectLog = now;
      this.o.log('data.tunnel-rejected', { total: this.rejectedCount });
    }
  }

  private accept(s: Socket): void {
    s.on('error', () => undefined);
    if (this.closed) return this.reject(s);
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      this.track(s);
      waiter.resolve(s);
      return;
    }
    if (this.idleSockets.length >= this.o.maxIdle) return this.reject(s);
    this.track(s);
    const entry: Idle = {
      socket: s,
      // Never expected to send first or to close on its own: either destroys it and counts as unsolicited.
      onData: () => this.drop(entry, true),
      onClose: () => this.drop(entry, true),
      // Aged out: data-init dials again — not unsolicited.
      timer: setTimeout(() => this.drop(entry, false), this.o.idleMaxMs ?? TUNNEL_LIMITS.idleMaxMs),
    };
    s.on('data', entry.onData);
    s.once('close', entry.onClose);
    this.idleSockets.push(entry);
  }

  private track(s: Socket): void {
    this.all.add(s);
    s.once('close', () => this.all.delete(s));
  }

  private drop(entry: Idle, unsolicited: boolean): void {
    const i = this.idleSockets.indexOf(entry);
    if (i < 0) return;
    this.idleSockets.splice(i, 1);
    clearTimeout(entry.timer);
    entry.socket.removeListener('data', entry.onData);
    entry.socket.removeListener('close', entry.onClose);
    entry.socket.destroy();
    if (unsolicited && !this.closed) this.unsolicitedDial();
  }

  /** An idle tunnel connection for one exchange, or BridgeError('sandbox-not-ready') after `timeoutMs`. */
  take(timeoutMs: number): Promise<Socket> {
    if (this.closed) return Promise.reject(new BridgeError('sandbox-not-ready'));
    const entry = this.idleSockets.shift();
    if (entry !== undefined) {
      clearTimeout(entry.timer);
      entry.socket.removeListener('data', entry.onData);
      entry.socket.removeListener('close', entry.onClose);
      return Promise.resolve(entry.socket);
    }
    return new Promise((resolve, reject) => {
      const w = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(w);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new BridgeError('sandbox-not-ready'));
        }, timeoutMs),
      };
      this.waiters.push(w);
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const e of this.idleSockets.splice(0)) {
      clearTimeout(e.timer);
      e.socket.removeListener('close', e.onClose);
    }
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new BridgeError('sandbox-not-ready'));
    }
    for (const s of this.all) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    rmSync(this.path, { force: true });
  }
}
