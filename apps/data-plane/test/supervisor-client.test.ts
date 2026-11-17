// Independent review L2: the data plane's supervisor client reads the Verdict as a stream with a byte cap.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpSupervisorClient } from '../src/supervisor-client.ts';

let server: Server;
let base = '';
let written = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/declared/v1/verify') {
      res.writeHead(200, { 'content-length': String(1024 * 1024) });
      res.end('x'.repeat(1024 * 1024));
      return;
    }
    // Chunked, no content-length, never-ending: only a streaming cap stops it.
    res.writeHead(200, { 'content-type': 'application/json' });
    const chunk = Buffer.alloc(1024, 0x20);
    const timer = setInterval(() => {
      written += chunk.length;
      if (!res.write(chunk)) return;
    }, 1);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('streaming byte caps (independent review L2)', () => {
  it('NFR-SEC-001 data-plane 的监督客户端按流读取并拒绝超过上限的回答', async () => {
    written = 0;
    await expect(new HttpSupervisorClient(`${base}/endless`, 'k'.repeat(32)).verify()).rejects.toThrow(/too large/);
    expect(written).toBeLessThan(512 * 1024);
    await expect(new HttpSupervisorClient(`${base}/declared`, 'k'.repeat(32)).verify()).rejects.toThrow(/too large/);
  });
});
