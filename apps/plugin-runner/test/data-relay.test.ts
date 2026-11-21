// Spec 044 AC7 (runner unit): the relay re-checks pinned addresses against the always-denied set (live interface
// addresses and control subnets included) before every connection, never resolves names, forwards bytes both ways, caps
// concurrent connections per sandbox, closes idle ones, and new pins apply to new connections. Synthetic only.
import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SourceRelay } from '../src/data/relay.ts';

let upstream: Server;
let port = 0;
beforeAll(async () => {
  upstream = createServer((s) => s.on('data', (d) => s.write(`echo:${d.toString()}`)));
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  port = (upstream.address() as { port: number }).port;
});
afterAll(() => new Promise<void>((r) => upstream.close(() => r())));

function relay(pins: string[], o: { idleMs?: number; max?: number; iface?: () => { addresses: string[]; controlSubnets: string[] } } = {}) {
  const dialed: string[] = [];
  const log: string[] = [];
  const r = new SourceRelay(join(mkdtempSync(join(tmpdir(), 'gd-relay-')), '0.sock'), pins, 5432, { open: 0 }, {
    deployment: ['172.30.0.0/16'],
    interfaces: o.iface ?? (() => ({ addresses: ['172.30.140.20', '10.213.9.9'], controlSubnets: ['172.30.140.0/24'] })),
    // The pinned address is what the relay dials; the test routes it to a loopback echo server.
    connect: (p, host) => (dialed.push(`${host}:${p}`), netConnect({ port, host: '127.0.0.1' })),
    log: (event, data) => log.push(`${event}:${String(data?.reason ?? '')}`),
    ...(o.idleMs === undefined ? {} : { idleMs: o.idleMs }),
    ...(o.max === undefined ? {} : { maxConnections: o.max }),
  });
  return { r, dialed, log };
}
const roundTrip = (path: string, text: string) =>
  new Promise<string>((resolve) => {
    const c: Socket = netConnect(path);
    let got = '';
    c.on('data', (d) => {
      got += d.toString();
      c.end();
    });
    c.on('close', () => resolve(got));
    c.on('error', () => resolve('ERR'));
    c.write(text);
  });

describe('AC7 中继', () => {
  it('NFR-SEC-008 中继连接前以永远拒绝的范围与运行器自身地址复核钉住地址', async () => {
    const ok = relay(['10.213.1.10']);
    await ok.r.listen();
    expect(await roundTrip(ok.r.path, 'hi')).toBe('echo:hi');
    expect(ok.dialed).toEqual(['10.213.1.10:5432']);
    // Pins tampered to loopback, the runner's own address, its control subnet or metadata: refused before dialing.
    for (const pins of [['127.0.0.1'], ['172.30.140.20'], ['172.30.140.77'], ['169.254.169.254'], ['10.213.9.9'], ['::ffff:127.0.0.1']]) {
      const bad = relay(pins);
      await bad.r.listen();
      expect(await roundTrip(bad.r.path, 'x'), pins[0]).not.toMatch(/echo/);
      expect(bad.dialed).toEqual([]);
      expect(bad.log[0]).toMatch(/^data\.relay-refused:pins-denied/);
      await bad.r.close();
    }
    await ok.r.close();
  });

  it('REQ-DP-009 中继不解析主机名，钉住列表中的名称即拒绝', async () => {
    const r = relay(['pg.synth.example']);
    await r.r.listen();
    expect(await roundTrip(r.r.path, 'x')).not.toMatch(/echo/);
    expect(r.dialed).toEqual([]);
    expect(r.log[0]).toBe('data.relay-refused:pins-invalid');
    await r.r.close();
  });

  it('REQ-DP-009 并发上限、空闲断开与更新钉住只影响新连接', async () => {
    const r = relay(['10.213.1.10'], { max: 1, idleMs: 200 });
    await r.r.listen();
    const held = netConnect(r.r.path);
    await new Promise((res) => setTimeout(res, 50));
    expect(await roundTrip(r.r.path, 'second')).not.toMatch(/echo/);
    const closed = await new Promise<boolean>((res) => {
      held.on('close', () => res(true));
      setTimeout(() => res(false), 2000);
    });
    expect(closed).toBe(true);
    r.r.setPins(['10.213.1.11']);
    expect(await roundTrip(r.r.path, 'again')).toBe('echo:again');
    expect(r.dialed).toEqual(['10.213.1.10:5432', '10.213.1.11:5432']);
    await r.r.close();
  });
});
