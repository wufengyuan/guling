// PX-E10 prototype (NOT product): ADR-0046 "数据源允许清单与登记" and the data-plugin host's relay. Registration
// resolves a data source host name through DNS only (never getaddrinfo, so `127.1` / `2130706433` are not addresses),
// requires every answer to be inside the tenant allowlist and outside the always-denied ranges, and pins the result.
// The relay is TCP-level (TLS stays end to end) from a Unix socket bind-mounted into one sandbox to the pinned
// address; it never re-resolves. A refresh that resolves outside the allowlist disables the source and its relays.
import { BlockList, connect, createServer, isIP, type Server, type Socket } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { createSocket } from 'node:dgram';
import { chmodSync, rmSync } from 'node:fs';

export interface AllowEntry { cidr: string; port: number }
export interface Source { id: string; tenant: string; hostname: string; port: number; pinned: string[]; state: 'active' | 'disabled'; reason?: string; history: { t: number; event: string; detail?: unknown }[] }

const FIXED_DENY = ['127.0.0.0/8', '0.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4', '240.0.0.0/4', '255.255.255.255/32', '::1/128', '::/128', 'fe80::/10', 'ff00::/8', 'fc00::/7'];
export function denyList(extra: string[]): BlockList {
  const b = new BlockList();
  for (const c of [...FIXED_DENY, ...extra]) { const [a, l] = c.split('/'); b.addSubnet(a!, Number(l), isIP(a!) === 6 ? 'ipv6' : 'ipv4'); }
  return b;
}
/** IPv4-mapped IPv6 (::ffff:127.0.0.1) is judged as IPv4. */
export const canon = (a: string) => {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
  if (m) return m[1]!;
  const h = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(a);
  if (h) { const x = parseInt(h[1]!, 16), y = parseInt(h[2]!, 16); return `${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`; }
  return a.toLowerCase();
};
const expand6 = (ip: string) => { const [l, r] = ip.split('::'); const L = l ? l.split(':') : [], R = r !== undefined && r ? r.split(':') : []; const mid = r === undefined ? [] : Array.from({ length: 8 - L.length - R.length }, () => '0'); return [...L, ...mid, ...R]; };
const fam = (a: string) => (isIP(a) === 6 ? 'ipv6' : 'ipv4');
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

export class DataSources {
  readonly sources = new Map<string, Source>();
  readonly relays: { inst: string; name: string; source: string; server: Server; conns: Set<Socket> }[] = [];
  readonly log: Record<string, unknown>[] = [];
  private readonly deny: BlockList;
  private readonly resolver = new Resolver({ timeout: 1500, tries: 1 });
  constructor(denyCidrs: string[], dnsServer: string) { this.deny = denyList(denyCidrs); this.resolver.setServers([dnsServer]); }

  private inAllow(a: string, port: number, allow: AllowEntry[]): boolean {
    return allow.some((e) => { if (e.port !== port) return false; const [n, l] = e.cidr.split('/'); if (isIP(n!) !== isIP(a)) return false; const b = new BlockList(); b.addSubnet(n!, Number(l), fam(n!)); return b.check(a, fam(a)); });
  }
  /** Resolve and judge. Every answer must pass; one bad answer rejects the whole set. */
  async judge(hostname: string, port: number, allow: AllowEntry[]): Promise<{ ok: boolean; addrs: string[]; reason?: string }> {
    let addrs: string[];
    if (isIP(hostname)) addrs = [canon(hostname)];
    else {
      if (!HOSTNAME.test(hostname)) return { ok: false, addrs: [], reason: 'bad-hostname' };
      const a4 = await this.resolver.resolve4(hostname).catch(() => [] as string[]);
      const a6 = await this.resolver.resolve6(hostname).catch(() => [] as string[]);
      addrs = [...a4, ...a6].map(canon);
    }
    if (!addrs.length) return { ok: false, addrs, reason: 'no-address' };
    for (const a of addrs) if (this.deny.check(a, fam(a))) return { ok: false, addrs, reason: `always-denied:${a}` };
    for (const a of addrs) if (!this.inAllow(a, port, allow)) return { ok: false, addrs, reason: `outside-allowlist:${a}:${port}` };
    return { ok: true, addrs: addrs.toSorted() };
  }
  async register(id: string, tenant: string, hostname: string, port: number, allow: AllowEntry[]) {
    const j = await this.judge(hostname, port, allow);
    if (!j.ok) { this.log.push({ t: Date.now(), event: 'register-refused', id, hostname, port, ...j }); return { ok: false, ...j }; }
    const s: Source = { id, tenant, hostname, port, pinned: j.addrs, state: 'active', history: [{ t: Date.now(), event: 'pinned', detail: j.addrs }] };
    this.sources.set(id, s);
    return { ok: true, pinned: s.pinned };
  }
  /** Periodic refresh: a change that stays inside the allowlist re-pins; anything else disables and alerts. */
  async refresh(id: string, allow: AllowEntry[]) {
    const s = this.sources.get(id);
    if (!s) return { ok: false, reason: 'unknown' };
    const j = await this.judge(s.hostname, s.port, allow);
    if (!j.ok) {
      s.state = 'disabled'; s.reason = j.reason; s.history.push({ t: Date.now(), event: 'disabled', detail: j });
      for (const r of this.relays.filter((x) => x.source === id)) { r.server.close(); for (const c of r.conns) c.destroy(); }
      this.log.push({ t: Date.now(), event: 'ALERT source-disabled', id, ...j });
      return { ok: false, state: s.state, ...j };
    }
    if (j.addrs.join() !== s.pinned.join()) { s.history.push({ t: Date.now(), event: 're-pinned', detail: j.addrs }); s.pinned = j.addrs; }
    return { ok: true, state: s.state, pinned: s.pinned };
  }
  /** One Unix socket per (sandbox, source); connects only to the pinned address, re-checked against the deny list. */
  relay(inst: string, name: string, sourceId: string, socketPath: string) {
    const s = this.sources.get(sourceId);
    if (!s || s.state !== 'active') return { ok: false, reason: 'source-not-active' };
    rmSync(socketPath, { force: true });
    const conns = new Set<Socket>();
    const server = createServer((c) => {
      const src = this.sources.get(sourceId)!;
      const addr = src.pinned[0]!;
      if (src.state !== 'active' || this.deny.check(addr, fam(addr))) { this.log.push({ t: Date.now(), event: 'relay-refused', inst, name, sourceId }); c.destroy(); return; }
      if (conns.size >= 8) { this.log.push({ t: Date.now(), event: 'relay-conn-limit', inst, name }); c.destroy(); return; }
      const u = connect({ host: addr, port: src.port, family: isIP(addr) });
      conns.add(c);
      let up = 0, down = 0;
      c.on('data', (d) => { up += d.length; }); u.on('data', (d) => { down += d.length; });
      c.pipe(u); u.pipe(c);
      c.setTimeout(300_000, () => c.destroy());
      const end = () => { if (conns.delete(c)) this.log.push({ t: Date.now(), event: 'relay-conn', inst, name, sourceId, to: `${addr}:${src.port}`, up, down }); u.destroy(); c.destroy(); };
      c.on('close', end); u.on('close', end); c.on('error', end); u.on('error', end);
    });
    server.listen(socketPath, () => chmodSync(socketPath, 0o666));
    this.relays.push({ inst, name, source: sourceId, server, conns });
    return { ok: true, socketPath, to: `${s.pinned[0]}:${s.port}` };
  }
  closeRelays(inst: string) { for (const r of this.relays.filter((x) => x.inst === inst)) { r.server.close(); for (const c of r.conns) c.destroy(); } }
}

/** Minimal authoritative DNS (A / AAAA, answers settable at run time) for rebinding cases. Unknown names: NXDOMAIN. */
export function fakeDns(port: number, answers: Map<string, { a?: string[]; aaaa?: string[] }>) {
  const sock = createSocket('udp4');
  sock.on('message', (q, rinfo) => {
    try {
      let off = 12; const labels: string[] = [];
      while (q[off]! !== 0) { const n = q[off]!; labels.push(q.subarray(off + 1, off + 1 + n).toString('latin1')); off += n + 1; }
      const qEnd = off + 5; const qtype = q.readUInt16BE(off + 1);
      const name = labels.join('.').toLowerCase();
      const ent = answers.get(name);
      const list = qtype === 1 ? ent?.a ?? [] : qtype === 28 ? ent?.aaaa ?? [] : [];
      const hdr = Buffer.alloc(12); q.copy(hdr, 0, 0, 2);
      hdr.writeUInt16BE(ent ? 0x8180 : 0x8183, 2); hdr.writeUInt16BE(1, 4); hdr.writeUInt16BE(list.length, 6);
      const ans = list.map((ip) => {
        const rd = qtype === 1 ? Buffer.from(ip.split('.').map(Number)) : Buffer.from(expand6(ip).flatMap((h) => { const v = parseInt(h || '0', 16); return [v >> 8, v & 255]; }));
        const r = Buffer.alloc(12); r.writeUInt16BE(0xc00c, 0); r.writeUInt16BE(qtype, 2); r.writeUInt16BE(1, 4); r.writeUInt32BE(1, 6); r.writeUInt16BE(rd.length, 10);
        return Buffer.concat([r, rd]);
      });
      sock.send(Buffer.concat([hdr, q.subarray(12, qEnd), ...ans]), rinfo.port, rinfo.address);
    } catch { /* malformed query */ }
  });
  sock.bind(port, '127.0.0.1');
  return sock;
}
