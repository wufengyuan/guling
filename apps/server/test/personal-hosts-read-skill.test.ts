// Spec 042 T013 (security review L5): the read-skill answer of a personal host is read with a byte cap — an oversized
// body is refused before it is parsed (with or without a content-length). Synthetic data only.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PersonalHostError, type SupervisorClient } from '@guling/core';
import { HttpPersonalHosts, READ_SKILL_RESPONSE_MAX } from '../src/personal-hosts.ts';

let server: Server;
let url = '';
let mode: 'ok' | 'big-declared' | 'big-chunked' = 'ok';
beforeAll(async () => {
  server = createServer((_req, res) => {
    const ok = JSON.stringify({ found: true, content: '合成正文', truncated: false });
    if (mode === 'ok') return void res.writeHead(200, { 'content-type': 'application/json' }).end(ok);
    const big = JSON.stringify({ found: true, content: 'x'.repeat(READ_SKILL_RESPONSE_MAX + 10), truncated: false });
    if (mode === 'big-declared') return void res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) }).end(big);
    res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' });
    for (let i = 0; i < big.length; i += 16_384) res.write(big.slice(i, i + 16_384));
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(() => r(null)));
});

const hosts = () => new HttpPersonalHosts([{ hostId: 'h1', kernelVersion: '0.2.2-rc.1', url, secret: 'synthetic-secret-0000000000000000', supervisor: {} as SupervisorClient }]);

describe('规格 042 read-skill 宿主应答上限', () => {
  it('REQ-PLG-007 正常应答照常解析，超过上限的应答不解析即拒绝', async () => {
    mode = 'ok';
    expect(await hosts().readSkill('h1', 'i1', '/w', 's')).toEqual({ found: true, content: '合成正文', truncated: false });
    for (const m of ['big-declared', 'big-chunked'] as const) {
      mode = m;
      const e = await hosts().readSkill('h1', 'i1', '/w', 's').catch((x: unknown) => x);
      expect(e, m).toBeInstanceOf(PersonalHostError);
      expect(String((e as Error).message), m).toContain('too large');
    }
  });
});
