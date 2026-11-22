// Spec 019 AC5 (NFR-SEC-002): the provider key travels only in the Authorization header to the catalog entry's backend;
// backend redirects are never followed (an existing defect fixed here), so the key cannot be carried elsewhere.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, ModelKeySource, compileFormats } from '@guling/core';
import { listenGateway, type Listening } from '../src/http.ts';
import { mintTestToken, testTokenKey } from './token.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const INSTANCE = 'g11111111-abcdef01-a1b2c3';
const PROVIDER_KEY = 'synthetic-provider-key-0123456789';
const hits: { server: string; headers: IncomingHttpHeaders }[] = [];
const logs: Record<string, unknown>[] = [];
let redirect = false;
let backend: Server;
let elsewhere: Server;
let gw: Listening;
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  elsewhere = createServer((req, res) => {
    hits.push({ server: 'elsewhere', headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"choices":[]}');
  });
  const elsewhereUrl = await listen(elsewhere);
  backend = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits.push({ server: 'backend', headers: req.headers });
      if (redirect) return void res.writeHead(307, { location: `${elsewhereUrl}/v1/chat/completions` }).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  const url = `${await listen(backend)}/v1`;
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    modelKeys: new ModelKeySource({ read: async () => PROVIDER_KEY }),
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true } : undefined) },
    routes: { get: async () => ({ backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, keyRef: `openbao:kv/guling/${T}/models/vendor-a` }), list: async () => ['keyed'] },
    usage: { add: async () => undefined },
    audit: { record: () => undefined },
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false }], ['openai-compatible', { egress: true }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
    log: (e) => void logs.push(e),
  });
  gw = await listenGateway(svc, { sim: { url }, 'openai-compatible': { url } }, 0, '127.0.0.1', (e) => void logs.push(e));
});
afterAll(async () => {
  await gw.close();
  await new Promise((r) => backend.close(r));
  await new Promise((r) => elsewhere.close(r));
});
const post = () => fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mintTestToken(KEY, INSTANCE, ['keyed'])}` }, body: JSON.stringify({ model: 'keyed', messages: [{ role: 'user', content: 'hi' }] }) });

describe('NFR-SEC-002 后端 3xx 不跟随、密钥不外发（规格 019 AC5）', () => {
  it('sends the key as Authorization: Bearer to the catalog entry\'s backend only', async () => {
    hits.length = 0;
    const r = await post();
    expect(r.status).toBe(200);
    expect(hits).toEqual([{ server: 'backend', headers: expect.objectContaining({ authorization: `Bearer ${PROVIDER_KEY}` }) }]);
    expect(JSON.stringify(await r.json())).not.toContain(PROVIDER_KEY);
  });

  it('a backend 3xx is an error (502); the redirect target never sees the key', async () => {
    redirect = true;
    hits.length = 0;
    try {
      const r = await post();
      expect(r.status).toBe(502);
      expect(hits.map((h) => h.server)).toEqual(['backend']);
    } finally {
      redirect = false;
    }
  });

  it('the key never appears in the gateway\'s logs', () => {
    expect(JSON.stringify(logs)).not.toContain(PROVIDER_KEY);
  });
});
