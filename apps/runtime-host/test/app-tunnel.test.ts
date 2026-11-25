// Spec 051: the app tunnel — the sandbox side dials out to up/app.sock and is piped to the kernel's web server on its
// loopback; the host writes one request per connection under fixed caps. A local HTTP server stands in for DSH's.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { AppTunnel, AppTunnelError } from '../src/relay/app-tunnel.ts';

let dir: string;
let web: Server;
let port: number;
const sockets: Socket[] = [];

/** The forwarder's side, reduced: dial `n` idle connections; on the first byte pipe to the web server. */
function sandboxDial(path: string, n: number): void {
  for (let i = 0; i < n; i++) {
    const up = connect(path);
    sockets.push(up);
    up.on('error', () => undefined);
    up.once('data', (first: Buffer) => {
      const local = connect(port, '127.0.0.1');
      local.write(first);
      up.pipe(local);
      local.pipe(up);
    });
  }
}
const settle = () => new Promise((r) => setTimeout(r, 50));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gl-at-'));
  web = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/big') return void res.end(Buffer.alloc(4096, 1));
      res.writeHead(201, { 'content-type': 'application/json', 'x-seen-host': String(req.headers.host), 'x-seen-cookie': String(req.headers.cookie ?? '') });
      res.end(JSON.stringify({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf8'), type: req.headers['content-type'] ?? null }));
    });
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  port = (web.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((r) => web.close(r));
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  for (const s of sockets.splice(0)) s.destroy();
});

describe('REQ-PLG-001 插件应用隧道（规格 051）', () => {
  it('一次请求经沙箱拨出的空闲连接到达回环 Web 服务；只写固定 Host 与 Connection: close', async () => {
    const t = new AppTunnel({ path: join(dir, 'a.sock') });
    await t.start();
    sandboxDial(join(dir, 'a.sock'), 2);
    await settle();
    expect(t.idleCount()).toBe(2);
    const r = await t.request({ method: 'POST', path: '/pipeline/run?x=1', headers: { 'content-type': 'text/csv' }, body: Buffer.from('a,b\n1,2\n') }, { maxBytes: 1 << 20, timeoutMs: 5_000 });
    expect(r.status).toBe(201);
    expect(JSON.parse(r.body.toString('utf8'))).toEqual({ method: 'POST', url: '/pipeline/run?x=1', body: 'a,b\n1,2\n', type: 'text/csv' });
    expect(r.headers).toContainEqual(['x-seen-host', '127.0.0.1']);
    expect(r.headers).toContainEqual(['x-seen-cookie', '']);
    // The used connection is gone (one request per connection).
    expect(t.idleCount()).toBe(1);
    await t.close();
  });

  it('空闲连接超过上限即关闭；没有连接时在等待时限后以 no-tunnel 失败', async () => {
    const t = new AppTunnel({ path: join(dir, 'b.sock'), maxIdle: 2, waitMs: 100 });
    await t.start();
    await expect(t.request({ method: 'GET', path: '/', headers: {}, body: Buffer.alloc(0) }, { maxBytes: 1024, timeoutMs: 1_000 })).rejects.toMatchObject({ code: 'no-tunnel' });
    sandboxDial(join(dir, 'b.sock'), 5);
    await settle();
    expect(t.idleCount()).toBe(2);
    await t.close();
  });

  it('响应超过上限、路径与头不合规即拒绝', async () => {
    const t = new AppTunnel({ path: join(dir, 'c.sock') });
    await t.start();
    sandboxDial(join(dir, 'c.sock'), 3);
    await settle();
    await expect(t.request({ method: 'GET', path: '/big', headers: {}, body: Buffer.alloc(0) }, { maxBytes: 1024, timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'too-large' });
    const bads: Partial<{ path: string; method: string; headers: Record<string, string> }>[] = [{ path: 'relative' }, { path: '//evil/x' }, { path: '/a b' }, { path: '/a\r\nx: y' }, { method: 'CONNECT' }, { headers: { 'x-a': 'v\r\nInjected: 1' } }, { headers: { 'Bad Name': 'v' } }];
    for (const bad of bads) {
      await expect(t.request({ method: 'GET', path: '/', headers: {}, body: Buffer.alloc(0), ...bad }, { maxBytes: 1024, timeoutMs: 1_000 })).rejects.toBeInstanceOf(AppTunnelError);
    }
    await t.close();
  });

  it('每实例同时进行的请求有上限，超出即 busy（安全审查 M3）', async () => {
    const t = new AppTunnel({ path: join(dir, 'e.sock'), maxInFlight: 1, waitMs: 300 });
    await t.start();
    const first = t.request({ method: 'GET', path: '/', headers: {}, body: Buffer.alloc(0) }, { maxBytes: 1024, timeoutMs: 1_000 }).catch((e: unknown) => e);
    await expect(t.request({ method: 'GET', path: '/', headers: {}, body: Buffer.alloc(0) }, { maxBytes: 1024, timeoutMs: 1_000 })).rejects.toMatchObject({ code: 'busy' });
    expect(await first).toMatchObject({ code: 'no-tunnel' });
    await t.close();
  });

  it('沙箱一侧在请求之前发送字节的连接被丢弃', async () => {
    const t = new AppTunnel({ path: join(dir, 'd.sock') });
    await t.start();
    const s = connect(join(dir, 'd.sock'));
    sockets.push(s);
    await settle();
    expect(t.idleCount()).toBe(1);
    s.write('HTTP/1.1 200 OK\r\n\r\nspoof');
    await settle();
    expect(t.idleCount()).toBe(0);
    await t.close();
  });
});
