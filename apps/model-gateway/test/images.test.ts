// Spec 052: image_url data URIs pass through the gateway's HTTP surface unchanged to an image backend; refused otherwise.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats, type AuditEvent } from '@guling/core';
import { mintTestToken, testTokenKey } from './token.ts';
import { listenGateway, type Listening } from '../src/http.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const INSTANCE = 'g11111111-abcdef01-a1b2c3';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const seen: Record<string, unknown>[] = [];
const audits: AuditEvent[] = [];
let backend: Server;
const gws: Listening[] = [];
const auth = { authorization: `Bearer ${mintTestToken(KEY, INSTANCE, ['claude', 'cloud-text'])}` };
let url = '';

async function gateway(egressImages: boolean): Promise<Listening> {
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true } : undefined) },
    routes: { get: async (_t, n) => (n === 'claude' ? { backend: 'claude-gate', backendModel: 'claude-sonnet', egress: true, keyRef: null } : n === 'cloud-text' ? { backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, keyRef: null } : undefined), list: async () => ['claude', 'cloud-text'] },
    usage: { add: async () => undefined },
    audit: { record: (e) => void audits.push(e) },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    backends: new Map<string, { egress: boolean; imageInput?: boolean }>([['sim', { egress: false }], ['openai-compatible', { egress: true }], ['claude-gate', { egress: true, imageInput: true }]]),
    egressImages,
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  const gw = await listenGateway(svc, { sim: { url }, 'openai-compatible': { url }, 'claude-gate': { url } }, 0, '127.0.0.1');
  gws.push(gw);
  return gw;
}

beforeAll(async () => {
  backend = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: '一张合成截图' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  for (const g of gws) await g.close();
  await new Promise((r) => backend.close(r));
});

const message = (model: string, data = PNG) => ({ model, messages: [{ role: 'user', content: [{ type: 'text', text: '这张截图里是什么' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }] }] });
const post = (gw: Listening, body: unknown) => fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify(body) });

describe('规格 052 网关图片透传', () => {
  it('allowed: the image reaches the image backend byte for byte, and the egress audit has counts only', async () => {
    const gw = await gateway(true);
    const res = await post(gw, message('claude'));
    expect(res.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ model: 'claude-sonnet', messages: message('claude').messages });
    expect(audits.at(-1)).toMatchObject({ type: 'egress.allowed', after: { images: { count: 1 } } });
    expect(JSON.stringify(audits)).not.toContain(PNG.slice(0, 16));
  });

  it('a request of several MiB of images fits the body limit (DSH bounds history images to 6 MiB per request)', async () => {
    const gw = await gateway(true);
    const big = Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(4 * 1024 * 1024, 7)]).toString('base64');
    expect((await post(gw, message('claude', big))).status).toBe(200);
  });

  it('not allowed: refused (403, audited) and nothing reaches the backend; a text-only backend is refused (400)', async () => {
    const before = seen.length;
    const off = await gateway(false);
    const denied = await post(off, message('claude'));
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { rules: string[] } }).error.rules).toEqual(['non-text-content']);
    const on = await gateway(true);
    expect((await post(on, message('cloud-text'))).status).toBe(400);
    expect(seen.length).toBe(before);
  });
});
