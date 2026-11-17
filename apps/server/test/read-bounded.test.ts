// Independent review L2: control, catalog and supervisor bodies are read as a stream with a byte cap; a body without
// content-length that keeps growing is cut off at the cap instead of being read whole first.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readBounded } from '../src/plugins.ts';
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
  it('NFR-SEC-001 readBounded 按流读取并在上限处停止', async () => {
    expect(await readBounded(new Response('{"a":1}'), 16)).toBe('{"a":1}');
    expect(await readBounded(new Response(null), 16)).toBe('');
    written = 0;
    await expect(readBounded(await fetch(`${base}/endless`), 8 * 1024)).rejects.toThrow(/too large/);
    // Stopped near the cap, not after reading an unbounded body.
    expect(written).toBeLessThan(512 * 1024);
    await expect(readBounded(await fetch(`${base}/declared/v1/verify`), 8 * 1024)).rejects.toThrow(/too large/);
  });

  it('NFR-SEC-001 server 的监督客户端拒绝超过上限的回答', async () => {
    for (const Client of [HttpSupervisorClient]) {
      await expect(new Client(`${base}/endless`, 'k'.repeat(32)).verify()).rejects.toThrow(/too large/);
      await expect(new Client(`${base}/declared`, 'k'.repeat(32)).verify()).rejects.toThrow(/too large/);
    }
  });
});
