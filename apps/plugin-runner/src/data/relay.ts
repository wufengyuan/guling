// Data source relay (spec 044 design 4.5, AC7; NFR-SEC-008): one Unix socket per (sandbox, registered data source),
// bind-mounted into the sandbox at /run/ds/<index>.sock. Each connection is re-checked against the always-denied set —
// including the runner's own interface addresses and control subnets read live — and then forwarded at TCP level to a
// pinned address and the registered port (TLS stays end to end). Never resolves a name, never follows anything.
import { connect, createServer, type Server, type Socket } from 'node:net';
import { chmodSync, rmSync } from 'node:fs';
import { deniedSet, pinsProblem } from '@guling/core';

export const RELAY_MAX_CONNECTIONS = 16;
export const RELAY_IDLE_MS = 5 * 60_000;

export interface RelayDeps {
  /** Deployment part of the always-denied set (DATA_ALWAYS_DENY), listed explicitly. */
  deployment: readonly string[];
  /** Live interface addresses and control subnets of the runner (read on every connection). */
  interfaces: () => { addresses: string[]; controlSubnets: string[] };
  connect?: (port: number, host: string) => Socket;
  log: (event: string, data?: Record<string, unknown>) => void;
  idleMs?: number;
  maxConnections?: number;
}

export class SourceRelay {
  private readonly server: Server;
  private readonly deps: RelayDeps;
  private pins: string[];
  private readonly port: number;
  private readonly sockets = new Set<Socket>();
  /** Shared across a sandbox's relays: the per-sandbox connection cap. */
  private readonly counter: { open: number };
  readonly path: string;
  bytes = 0;

  constructor(path: string, pins: readonly string[], port: number, counter: { open: number }, deps: RelayDeps) {
    this.path = path;
    this.pins = [...pins];
    this.port = port;
    this.deps = deps;
    this.counter = counter;
    this.server = createServer((client) => this.accept(client));
  }

  async listen(): Promise<void> {
    rmSync(this.path, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.path, () => resolve());
    });
    // The sandbox's uid 65534 connects through the bind mount.
    chmodSync(this.path, 0o666);
  }

  /** Refresh (design 4.5): new connections use the new pins; open ones stay until idle. */
  setPins(pins: readonly string[]): void {
    this.pins = [...pins];
  }

  get connections(): number {
    return this.sockets.size;
  }

  private accept(client: Socket): void {
    const max = this.deps.maxConnections ?? RELAY_MAX_CONNECTIONS;
    if (this.counter.open >= max) {
      client.destroy();
      this.deps.log('data.relay-refused', { reason: 'too-many-connections' });
      return;
    }
    const live = this.deps.interfaces();
    let problem: string | undefined;
    try {
      problem = pinsProblem(this.pins, deniedSet(this.deps.deployment, live.addresses, live.controlSubnets));
    } catch {
      problem = 'denied-set-invalid';
    }
    if (problem !== undefined) {
      client.destroy();
      this.deps.log('data.relay-refused', { reason: problem });
      return;
    }
    this.counter.open++;
    const host = this.pins[0]!;
    const upstream = (this.deps.connect ?? ((port, h) => connect({ port, host: h })))(this.port, host);
    this.sockets.add(client);
    let closed = false;
    const done = () => {
      if (closed) return;
      closed = true;
      this.counter.open--;
      this.sockets.delete(client);
      client.destroy();
      upstream.destroy();
    };
    const idle = this.deps.idleMs ?? RELAY_IDLE_MS;
    client.setTimeout(idle, done);
    upstream.setTimeout(idle, done);
    client.on('data', (d: Buffer) => (this.bytes += d.length));
    upstream.on('data', (d: Buffer) => (this.bytes += d.length));
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', done);
    upstream.on('error', done);
    client.on('close', done);
    upstream.on('close', done);
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    rmSync(this.path, { force: true });
  }
}
