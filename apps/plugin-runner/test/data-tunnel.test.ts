// Spec 046 AC3 / AC9 (runner unit, real Unix sockets): the runner's per-sandbox tunnel listener — a bounded number of idle
// dial-ins (extra ones closed and counted), each taken once, an idle connection that sends any byte or outlives the idle
// limit destroyed, sustained over-rate dial-ins reported as abuse, taking with nothing idle refused within the wait, and the
// pool sized for concurrency 4 with a server-request answer per call. Synthetic only.
import { mkdtempSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Tunnel, TUNNEL_LIMITS } from '../src/data/tunnel.ts';

const open: { close(): Promise<void> }[] = [];
const clients: Socket[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.destroy();
  for (const t of open.splice(0)) await t.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function tunnel(o: Partial<ConstructorParameters<typeof Tunnel>[1]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gd-tun-'));
  const log: { event: string; data?: Record<string, unknown> }[] = [];
  let abused = 0;
  const t = new Tunnel(join(dir, 't.sock'), { maxIdle: 6, log: (event, data) => log.push({ event, ...(data ? { data } : {}) }), onAbuse: () => abused++, ...o });
  await t.listen();
  open.push(t);
  return { t, path: join(dir, 't.sock'), dir, log, abused: () => abused };
}
/** Dials `n` connections (as data-init does) and waits until the runner has seen them. */
async function dial(path: string, n: number): Promise<Socket[]> {
  const out: Socket[] = [];
  for (let i = 0; i < n; i++) {
    const c = connect(path);
    c.on('error', () => undefined);
    clients.push(c);
    out.push(c);
    await new Promise<void>((r) => c.once('connect', () => r()));
  }
  await sleep(30);
  return out;
}
const closed = (s: Socket) => s.destroyed || s.readyState === 'closed' || !s.writable;

describe('AC3 隧道（规格 046）', () => {
  it('REQ-DP-009 运行器只保留有限条空闲隧道，多出的拨入被关闭', async () => {
    const { t, path, dir } = await tunnel({ maxIdle: 3 });
    // The directory and the socket: the sandbox's uid 65534 must be able to connect through the read-only bind.
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    expect(statSync(path).mode & 0o777).toBe(0o666);
    const socks = await dial(path, 5);
    await sleep(50);
    expect(t.idle).toBe(3);
    expect(t.rejected).toBe(2);
    expect(socks.filter(closed).length).toBe(2);
  });

  it('REQ-DP-009 每条隧道只取用一次，取用后不再计入空闲', async () => {
    const { t, path } = await tunnel();
    await dial(path, 2);
    const a = await t.take(100);
    const b = await t.take(100);
    expect(a).not.toBe(b);
    expect(t.idle).toBe(0);
    await expect(t.take(200)).rejects.toMatchObject({ code: 'sandbox-not-ready' });
  });

  it('REQ-DP-010 隧道耗尽时请求在两秒内被拒', async () => {
    const { t } = await tunnel();
    expect(TUNNEL_LIMITS.takeMs).toBe(2000);
    const t0 = Date.now();
    await expect(t.take(TUNNEL_LIMITS.takeMs)).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect(Date.now() - t0).toBeLessThan(2600);
    // A dial-in arriving while a take waits is handed over directly.
    const { t: t2, path } = await tunnel();
    const waiting = t2.take(1000);
    await dial(path, 1);
    await expect(waiting).resolves.toBeDefined();
  });

  it('NFR-SEC-008 隧道拨入持续超限即沙箱以 tunnel-abuse 退出，空闲连接收到字节或超龄即销毁', async () => {
    let now = 1_000_000;
    const { t, path, abused, log } = await tunnel({ maxIdle: 6, now: () => now, idleMaxMs: 60_000 });
    // Security M1: only unsolicited dial-ins count. A storm of dial-ins beyond the idle bound (none ever taken) for 10
    // consecutive seconds, each second over the rate, is abuse.
    await dial(path, 6);
    for (let s = 0; s < 9; s++) {
      await dial(path, TUNNEL_LIMITS.ratePerSecond + 2);
      now += 1000;
    }
    expect(abused()).toBe(0);
    await dial(path, TUNNEL_LIMITS.ratePerSecond + 2);
    expect(abused()).toBe(1);
    expect(t.rejected).toBe(10 * (TUNNEL_LIMITS.ratePerSecond + 2));
    expect(log.some((l) => l.event === 'data.tunnel-abuse')).toBe(true);
    // An idle connection that sends a byte is destroyed (data-init never writes first).
    const { t: t3, path: p3 } = await tunnel();
    const [talker] = await dial(p3, 1);
    expect(t3.idle).toBe(1);
    talker!.write('x');
    await sleep(50);
    expect(t3.idle).toBe(0);
    // Idle longer than the limit: destroyed (data-init dials again).
    const { t: t4, path: p4 } = await tunnel({ idleMaxMs: 100 });
    const [old] = await dial(p4, 1);
    expect(t4.idle).toBe(1);
    await sleep(250);
    expect(t4.idle).toBe(0);
    expect(closed(old!)).toBe(true);
    expect(TUNNEL_LIMITS.idleMaxMs).toBe(60_000);
    expect([TUNNEL_LIMITS.ratePerSecond, TUNNEL_LIMITS.abuseSeconds]).toEqual([20, 10]);
  });

  it('NFR-SEC-008 合法拨入从不计入滥用：每秒约 30 次调用持续 12 秒不触发 tunnel-abuse，也不拒绝拨入（安全审查 M1）', async () => {
    let now = 2_000_000;
    const { t, path, abused, log } = await tunnel({ maxIdle: 6, now: () => now });
    // data-init holds concurrency + 1 = 5 idle dial-ins and redials one after each use.
    await dial(path, 5);
    for (let sec = 0; sec < 12; sec++) {
      for (let i = 0; i < 30; i++) {
        const s = await t.take(1000);
        s.destroy();
        const c = connect(path);
        c.on('error', () => undefined);
        clients.push(c);
        await new Promise<void>((r) => c.once('connect', () => r()));
      }
      await sleep(20);
      now += 1000;
    }
    expect(abused()).toBe(0);
    expect(t.rejected).toBe(0);
    expect(log.some((l) => l.event === 'data.tunnel-abuse')).toBe(false);
    // The same tunnel still reports a dial storm (only the unsolicited dial-ins count).
    for (let s = 0; s < 10; s++) {
      await dial(path, TUNNEL_LIMITS.ratePerSecond + 8);
      now += 1000;
    }
    expect(abused()).toBe(1);
  }, 30_000);

  it('NFR-SEC-008 空闲隧道上先发字节或断开计为非请求拨入（安全审查 M1）', async () => {
    const now = 3_000_000;
    const { t, path, abused } = await tunnel({ maxIdle: 6, now: () => now });
    const socks = await dial(path, 4);
    socks[0]!.write('x');
    socks[1]!.destroy();
    await sleep(50);
    expect(t.idle).toBe(2);
    expect(t.unsolicited).toBe(2);
    expect(abused()).toBe(0);
  });

  it('REQ-DP-010 并发 4 且每个调用有服务器请求应答时隧道池不耗尽（文档审查 9）', async () => {
    // data-init keeps concurrency + 1 idle dial-ins and redials one after each use; the runner holds ≤ concurrency + 2.
    const concurrency = 4;
    const { t, path } = await tunnel({ maxIdle: concurrency + 2 });
    const redial = async (n: number) => void (await dial(path, n));
    await redial(concurrency + 1);
    // Each of 4 calls takes one tunnel for its request and a second for its server-request answer; data-init redials ≥ 50 ms after each use.
    const takes = Array.from({ length: concurrency }, async () => {
      const req = await t.take(TUNNEL_LIMITS.takeMs);
      void redial(1);
      const answer = await t.take(TUNNEL_LIMITS.takeMs);
      void redial(1);
      req.destroy();
      answer.destroy();
    });
    await expect(Promise.all(takes)).resolves.toBeDefined();
  });

  it('REQ-DP-009 关闭隧道时关闭监听与全部连接', async () => {
    const { t, path } = await tunnel();
    const socks = await dial(path, 2);
    await t.close();
    open.splice(open.indexOf(t), 1);
    await sleep(30);
    expect(socks.every(closed)).toBe(true);
    await expect(t.take(50)).rejects.toMatchObject({ code: 'sandbox-not-ready' });
  });
});
