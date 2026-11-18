// Shared nonce store on Valkey (spec 039 design 6, review H4). A minimal RESP client that only ever sends
// `AUTH <user> <password>`, `PING` and `SET stamp:<host>:<nonce> 1 NX PX 60000`, and only accepts the exact replies
// `+OK\r\n` (first use; AUTH), `$-1\r\n` (replay) and `+PONG\r\n` (PING). Replies match requests FIFO on one connection.
// Any other bytes, a timeout or a disconnect destroy the connection and fail EVERY outstanding request (503): a late
// reply on the old connection can never be handed to a later request. Reconnects back off exponentially up to 2 s;
// requests during the back-off fail at once.
import { connect, type Socket } from 'node:net';
import type { NonceStore } from './verify.ts';

export const NONCE_TTL_MS = 60_000;
const HOST = /^[a-z0-9][a-z0-9-]{2,62}$/;
const NONCE = /^[0-9a-f]{32}$/;

export class NonceStoreUnavailable extends Error {
  readonly code = 'stamp-store-unavailable';
}

export interface ValkeyOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  timeoutMs?: number;
  maxBackoffMs?: number;
  clock?: () => number;
  /** Key prefix of the nonces (`stamp` for the gateway and data plane; the package source uses `pkgstamp`, its own ACL user). */
  keyPrefix?: 'stamp' | 'pkgstamp';
}

type Reply = 'ok' | 'nil' | 'pong';
interface Pending {
  accept: readonly Reply[];
  resolve: (r: Reply) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}
interface Conn {
  socket: Socket;
  buf: Buffer;
  queue: Pending[];
  dead: boolean;
}

const BYTES: Record<Reply, Buffer> = { ok: Buffer.from('+OK\r\n'), nil: Buffer.from('$-1\r\n'), pong: Buffer.from('+PONG\r\n') };

export function encodeCommand(args: readonly string[]): Buffer {
  return Buffer.from(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`);
}

export class ValkeyNonceStore implements NonceStore {
  private readonly o: Required<ValkeyOptions>;
  private conn: Conn | undefined;
  private backoffMs = 0;
  private retryAt = 0;
  private closed = false;

  constructor(options: ValkeyOptions) {
    this.o = { timeoutMs: 200, maxBackoffMs: 2_000, clock: Date.now, keyPrefix: 'stamp', ...options };
  }

  async claim(host: string, nonce: string): Promise<boolean> {
    if (!HOST.test(host) || !NONCE.test(nonce)) throw new NonceStoreUnavailable('invalid nonce key');
    const r = await this.send(['SET', `${this.o.keyPrefix}:${host}:${nonce}`, '1', 'NX', 'PX', String(NONCE_TTL_MS)], ['ok', 'nil']);
    return r === 'ok';
  }

  async ping(): Promise<void> {
    await this.send(['PING'], ['pong']);
  }

  close(): void {
    this.closed = true;
    if (this.conn) this.fail(this.conn, new NonceStoreUnavailable('closed'));
  }

  private send(args: readonly string[], accept: readonly Reply[]): Promise<Reply> {
    if (this.closed) return Promise.reject(new NonceStoreUnavailable('closed'));
    const conn = this.connection();
    if (!conn) return Promise.reject(new NonceStoreUnavailable('backing off'));
    return this.enqueue(conn, args, accept);
  }

  private enqueue(conn: Conn, args: readonly string[], accept: readonly Reply[]): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => this.fail(conn, new NonceStoreUnavailable('timeout')), this.o.timeoutMs);
      conn.queue.push({ accept, resolve, reject, timer });
      conn.socket.write(encodeCommand(args));
    });
  }

  private connection(): Conn | undefined {
    if (this.conn && !this.conn.dead) return this.conn;
    if (this.o.clock() < this.retryAt) return undefined;
    const socket = connect({ host: this.o.host, port: this.o.port });
    socket.setNoDelay(true);
    const conn: Conn = { socket, buf: Buffer.alloc(0), queue: [], dead: false };
    this.conn = conn;
    socket.on('data', (d: Buffer) => this.onData(conn, d));
    socket.on('error', () => this.fail(conn, new NonceStoreUnavailable('connection error')));
    socket.on('close', () => this.fail(conn, new NonceStoreUnavailable('connection closed')));
    // AUTH is the first request on every connection; a wrong reply fails it and everything queued behind it.
    this.enqueue(conn, ['AUTH', this.o.user, this.o.password], ['ok']).then(
      () => {
        this.backoffMs = 0;
      },
      () => {},
    );
    return conn;
  }

  private onData(conn: Conn, d: Buffer): void {
    if (conn.dead) return;
    conn.buf = Buffer.concat([conn.buf, d]);
    // Match the whole chunk first; a protocol error anywhere in it (including trailing extra bytes) fails every
    // request of the chunk too, so a reply is only delivered when the chunk parsed cleanly.
    let i = 0;
    let off = 0;
    const done: [Pending, Reply][] = [];
    while (off < conn.buf.length) {
      const head = conn.queue[i];
      if (!head) {
        this.fail(conn, new NonceStoreUnavailable('unsolicited reply'));
        return;
      }
      const rest = conn.buf.subarray(off);
      let matched: Reply | undefined;
      let prefix = false;
      for (const r of head.accept) {
        const b = BYTES[r];
        if (rest.length >= b.length && rest.subarray(0, b.length).equals(b)) matched = r;
        else if (rest.length < b.length && b.subarray(0, rest.length).equals(rest)) prefix = true;
      }
      if (matched === undefined) {
        if (!prefix) {
          this.fail(conn, new NonceStoreUnavailable('protocol error'));
          return;
        }
        break;
      }
      done.push([head, matched]);
      off += BYTES[matched].length;
      i++;
    }
    conn.buf = conn.buf.subarray(off);
    conn.queue.splice(0, done.length);
    for (const [p, r] of done) {
      clearTimeout(p.timer);
      p.resolve(r);
    }
  }

  private fail(conn: Conn, error: Error): void {
    if (conn.dead) return;
    conn.dead = true;
    conn.socket.destroy();
    if (this.conn === conn) this.conn = undefined;
    for (const p of conn.queue.splice(0)) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    if (this.closed) return;
    this.backoffMs = Math.min(this.o.maxBackoffMs, this.backoffMs === 0 ? 50 : this.backoffMs * 2);
    this.retryAt = this.o.clock() + this.backoffMs;
  }
}
