// Spec 038 AC9: connector RPC (all connectors, initialize and tools/list included) refuses redirects and reads the
// response as a stream with a byte limit.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mcpRpc } from '../src/rpc.ts';

let server: Server;
let base = '';
beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/redirect') return void res.writeHead(302, { location: '/ok' }).end();
    if (req.url === '/ok') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
    if (req.url === '/sse') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } })}\n\n`);
    if (req.url === '/endless') {
      // No content-length; keeps streaming until the client stops reading.
      res.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(16 * 1024, 0x20);
      const timer = setInterval(() => res.write(chunk), 1);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

describe('NFR-SEC-001 连接器 RPC 不跟随重定向且按流限制字节数', () => {
  it('refuses redirects, limits streamed bytes for every method, accepts JSON and SSE answers', async () => {
    for (const method of ['initialize', 'tools/list', 'tools/call']) {
      await expect(mcpRpc(`${base}/redirect`, 't', method)).rejects.toBeDefined();
      await expect(mcpRpc(`${base}/endless`, 't', method, {}, 10_000, 128 * 1024)).rejects.toMatchObject({ reason: 'too-large' });
    }
    expect(await mcpRpc(`${base}/ok`, 't', 'tools/list')).toEqual({ tools: [] });
    expect(await mcpRpc(`${base}/sse`, 't', 'tools/call')).toEqual({ ok: true });
    await expect(mcpRpc(`${base}/missing`, 't', 'tools/list')).rejects.toMatchObject({ status: 404 });
  });
});
