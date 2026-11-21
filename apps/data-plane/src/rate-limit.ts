// Per-session rate limit and denial throttle on the shared Valkey (spec 044 design 5; coordinator decision 3; security
// L3). Two replicas share the counters. A minimal RESP client for the `dgate` ACL user (keys `dg:*`; AUTH, INCR, EXPIRE,
// SET NX EX, GET, SADD, SPOP, SMEMBERS, SREM, RENAME, DEL, PING). Any error, timeout or unexpected reply rejects: the caller
// refuses with `rate-unavailable` (the limiter) or audits every denial (the throttle).
import { connect, type Socket } from 'node:net';
import type { DataRateLimiter, DenialThrottle } from '@guling/core';

export interface DgateOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  timeoutMs?: number;
}

type Value = string | number | null | Value[];

class RespError extends Error {}

/** Parses one RESP reply from `buf`; returns [value, bytes used] or undefined when incomplete. */
export function parseReply(buf: Buffer, at = 0): [Value | RespError, number] | undefined {
  if (at >= buf.length) return undefined;
  const nl = buf.indexOf('\r\n', at);
  if (nl < 0) return undefined;
  const type = String.fromCharCode(buf[at]!);
  const line = buf.subarray(at + 1, nl).toString('utf8');
  const next = nl + 2;
  if (type === '+') return [line, next];
  if (type === '-') return [new RespError(line), next];
  if (type === ':') return [Number(line), next];
  if (type === '$') {
    const n = Number(line);
    if (n < 0) return [null, next];
    if (buf.length < next + n + 2) return undefined;
    return [buf.subarray(next, next + n).toString('utf8'), next + n + 2];
  }
  if (type === '*') {
    const n = Number(line);
    if (n < 0) return [null, next];
    const out: Value[] = [];
    let pos = next;
    for (let i = 0; i < n; i++) {
      const r = parseReply(buf, pos);
      if (r === undefined) return undefined;
      if (r[0] instanceof RespError) return [r[0], r[1]];
      out.push(r[0]);
      pos = r[1];
    }
    return [out, pos];
  }
  throw new RespError('protocol');
}

const encode = (args: readonly string[]) => Buffer.from(`*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`);

export class DgateClient {
  private readonly o: Required<DgateOptions>;
  private socket: Socket | undefined;
  private buf = Buffer.alloc(0);
  private queue: { resolve: (v: Value) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = [];

  constructor(o: DgateOptions) {
    this.o = { timeoutMs: 300, ...o };
  }

  private conn(): Socket {
    if (this.socket !== undefined && !this.socket.destroyed) return this.socket;
    const s = connect({ host: this.o.host, port: this.o.port });
    s.setNoDelay(true);
    this.socket = s;
    this.buf = Buffer.alloc(0);
    s.on('data', (d: Buffer) => this.onData(d));
    const fail = () => this.failAll(new RespError('connection lost'));
    s.on('error', fail);
    s.on('close', fail);
    this.queue.push({ resolve: () => undefined, reject: () => undefined, timer: setTimeout(() => this.failAll(new RespError('timeout')), this.o.timeoutMs) });
    s.write(encode(['AUTH', this.o.user, this.o.password]));
    return s;
  }

  private onData(d: Buffer): void {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      let r: ReturnType<typeof parseReply>;
      try {
        r = parseReply(this.buf);
      } catch {
        return this.failAll(new RespError('protocol'));
      }
      if (r === undefined) return;
      this.buf = this.buf.subarray(r[1]);
      const p = this.queue.shift();
      if (p === undefined) return this.failAll(new RespError('unsolicited'));
      clearTimeout(p.timer);
      if (r[0] instanceof RespError) {
        // A failed AUTH (first in the queue) poisons the connection.
        p.reject(r[0]);
        if (this.queue.length === 0 || r[0].message.includes('WRONGPASS')) this.failAll(r[0]);
      } else p.resolve(r[0]);
    }
  }

  private failAll(e: Error): void {
    this.socket?.destroy();
    this.socket = undefined;
    for (const p of this.queue.splice(0)) {
      clearTimeout(p.timer);
      p.reject(e);
    }
  }

  command(args: readonly string[]): Promise<Value> {
    const s = this.conn();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.failAll(new RespError('timeout')), this.o.timeoutMs);
      this.queue.push({ resolve, reject, timer });
      s.write(encode(args));
    });
  }

  close(): void {
    this.failAll(new RespError('closed'));
  }
}

const SESSION = /^[0-9a-f-]{36}$/;
const minute = (now: number) => Math.floor(now / 60_000);

/** INCR dg:m:<session>:<minute> and dg:t:<session>:<turn> (design 5), each an independent atomic command. */
export class ValkeyRateLimiter implements DataRateLimiter {
  private readonly c: { command(args: readonly string[]): Promise<Value> };
  private readonly rpm: number;
  private readonly perTurn: number;
  private readonly now: () => number;

  constructor(c: { command(args: readonly string[]): Promise<Value> }, o: { rpm: number; perTurn: number; now?: () => number }) {
    this.c = c;
    this.rpm = o.rpm;
    this.perTurn = o.perTurn;
    this.now = o.now ?? Date.now;
  }

  async take(sessionId: string, turnKey: string): Promise<'ok' | 'minute' | 'turn'> {
    if (!SESSION.test(sessionId) || !/^[0-9a-z]{1,20}$/.test(turnKey)) throw new Error('rate key invalid');
    const m = `dg:m:${sessionId}:${minute(this.now())}`;
    const t = `dg:t:${sessionId}:${turnKey}`;
    // Independent atomic commands (one shared connection; no MULTI that concurrent calls could interleave).
    const [minuteCount, , turnCount] = await Promise.all([this.c.command(['INCR', m]), this.c.command(['EXPIRE', m, '120', 'NX']), this.c.command(['INCR', t]), this.c.command(['EXPIRE', t, '3600', 'NX'])]);
    if (typeof minuteCount !== 'number' || typeof turnCount !== 'number') throw new Error('rate store reply');
    if (minuteCount > this.rpm) return 'minute';
    if (turnCount > this.perTurn) return 'turn';
    return 'ok';
  }
}

/**
 * First denial of (session, reason, mount) per minute window → audit (SET NX EX 180 on `dg:f:…`); later ones INCR the
 * counter `dg:d:<session>:<reason>:<mount>:<minute>` (EXPIRE 180 NX) and register `<counter>|<tenant>:<member>` in
 * `dg:idx:<minute>`. The sweeper drains closed windows only (≤ now − 2): it pops the index member (SPOP) and CLAIMS the
 * counter by renaming it to its own `dg:c:<replica>:…` key (listed in `dg:cidx:<replica>`) — RENAME is atomic, so exactly
 * one replica owns a counter and replicas never write duplicate summaries (security review L7). The claim is deleted only
 * after its summary audit was written (security re-review 5); an unacknowledged claim is returned again by the SAME
 * replica's next sweep. Pending counters of the earlier scheme (`dg:p:…` in `dg:pidx`) are claimed the same way.
 */
export interface DrainedDenial { tenantId: string; memberId: string; sessionId: string; reason: string; mount: string; suppressed: number; ack?: () => Promise<void> }

const COUNTER = /^dg:[dp]:([0-9a-f-]{36}):([a-z-]+):([a-z2-7]{16}|guling|data):(\d+)\|([0-9a-f-]{36}):([0-9a-f-]{36})$/;
const REPLICA = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A replica id from the host name (container hostname), reduced to safe characters. */
export function replicaIdOf(hostname: string): string {
  const id = hostname.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+/, '').slice(0, 63);
  return REPLICA.test(id) ? id : 'replica';
}

export class ValkeyDenialThrottle implements DenialThrottle {
  private readonly c: { command(args: readonly string[]): Promise<Value> };
  private readonly now: () => number;

  private readonly replica: string;

  constructor(c: { command(args: readonly string[]): Promise<Value> }, now: () => number = Date.now, replica = 'replica') {
    if (!REPLICA.test(replica)) throw new Error('throttle replica id invalid');
    this.c = c;
    this.now = now;
    this.replica = replica;
  }

  /** This replica's claim key of a counter key (`dg:d:…` or `dg:p:…`). */
  private claimKey(key: string): string {
    return `dg:c:${this.replica}:${key.slice('dg:d:'.length)}`;
  }

  async first(sessionId: string, reason: string, mount: string, ctx: { tenantId: string; memberId: string }): Promise<{ audit: boolean }> {
    if (!SESSION.test(sessionId) || !/^[a-z-]{1,40}$/.test(reason) || !/^[a-z2-7]{16}$|^guling$|^data$/.test(mount) || !SESSION.test(ctx.tenantId) || !SESSION.test(ctx.memberId)) throw new Error('throttle key invalid');
    const w = minute(this.now());
    const first = await this.c.command(['SET', `dg:f:${sessionId}:${reason}:${mount}:${w}`, '1', 'NX', 'EX', '180']);
    if (first === 'OK') return { audit: true };
    const key = `dg:d:${sessionId}:${reason}:${mount}:${w}`;
    await this.c.command(['INCR', key]);
    await this.c.command(['EXPIRE', key, '180', 'NX']);
    await this.c.command(['SADD', `dg:idx:${w}`, `${key}|${ctx.tenantId}:${ctx.memberId}`]);
    await this.c.command(['EXPIRE', `dg:idx:${w}`, '300', 'NX']);
    return { audit: false };
  }

  private entry(member: string, claim: string, n: Value): DrainedDenial | undefined {
    const m = COUNTER.exec(member);
    if (m === null || typeof n !== 'string' || !(Number(n) > 0)) return undefined;
    return {
      tenantId: m[5]!, memberId: m[6]!, sessionId: m[1]!, reason: m[2]!, mount: m[3]!, suppressed: Number(n),
      ack: async () => {
        await this.c.command(['DEL', claim]);
        await this.c.command(['SREM', `dg:cidx:${this.replica}`, member]);
      },
    };
  }

  /** Claims one counter (atomic RENAME to this replica's key); undefined when another replica got it or it expired. */
  private async claim(member: string): Promise<DrainedDenial | undefined> {
    if (COUNTER.exec(member) === null) return undefined;
    const key = member.slice(0, member.indexOf('|'));
    const claim = this.claimKey(key);
    try {
      await this.c.command(['RENAME', key, claim]);
    } catch {
      return undefined; // already expired or claimed by another replica
    }
    await this.c.command(['EXPIRE', claim, '3600', 'NX']);
    await this.c.command(['SADD', `dg:cidx:${this.replica}`, member]);
    return this.entry(member, claim, await this.c.command(['GET', claim]));
  }

  async drain(): Promise<DrainedDenial[]> {
    const out: DrainedDenial[] = [];
    // This replica's claims from an earlier sweep whose summary was not written yet.
    const mine = await this.c.command(['SMEMBERS', `dg:cidx:${this.replica}`]);
    for (const member of Array.isArray(mine) ? mine : []) {
      if (typeof member !== 'string') continue;
      const claim = COUNTER.exec(member) === null ? undefined : this.claimKey(member.slice(0, member.indexOf('|')));
      const e = claim === undefined ? undefined : this.entry(member, claim, await this.c.command(['GET', claim]));
      if (e === undefined) await this.c.command(['SREM', `dg:cidx:${this.replica}`, member]);
      else out.push(e);
    }
    // Pending counters of the earlier scheme: popped, then claimed (atomic) — never read by two replicas.
    for (let i = 0; i < 10_000; i++) {
      const member = await this.c.command(['SPOP', 'dg:pidx']);
      if (typeof member !== 'string') break;
      const e = await this.claim(member);
      if (e !== undefined) out.push(e);
    }
    const now = minute(this.now());
    // Only closed windows (≤ now − 2); counters live 180 s, so three windows back is enough.
    for (const w of [now - 4, now - 3, now - 2]) {
      for (let i = 0; i < 10_000; i++) {
        const member = await this.c.command(['SPOP', `dg:idx:${w}`]);
        if (typeof member !== 'string') break;
        const e = await this.claim(member);
        if (e !== undefined) out.push(e);
      }
    }
    return out;
  }
}
