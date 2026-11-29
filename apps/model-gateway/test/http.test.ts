// Spec 013 AC1/AC4/AC6: the gateway's HTTP surface against a stub backend.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats, type AuditEvent, type UsageRow } from '@guling/core';
import { mintTestToken, testTokenKey } from './token.ts';
import { BODY_LIMIT, listenGateway, type Listening } from '../src/http.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const INSTANCE = 'g11111111-abcdef01-a1b2c3';
const seen: Record<string, unknown>[] = [];
const seenHeaders: Record<string, unknown>[] = [];
const usage: UsageRow[] = [];
const audits: AuditEvent[] = [];
const logs: Record<string, unknown>[] = [];
let failBackend = false;
let garbage = false;
let backend: Server;
let gw: Listening;
const auth = { authorization: `Bearer ${mintTestToken(KEY, INSTANCE, ['cloud-a'])}` };

beforeAll(async () => {
  backend = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      seen.push(body);
      seenHeaders.push(req.headers);
      if (failBackend) return void res.writeHead(500).end(JSON.stringify({ error: `echo ${raw}` }));
      if (garbage) return void res.writeHead(200, { 'content-type': 'application/json' }).end(`not json: ${raw}`);
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你好' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } })}\n\n`);
        return void res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: '你好' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true } : undefined) },
    routes: { get: async (_t, n) => (n === 'cloud-a' ? { backend: 'openai-compatible', backendModel: 'gpt-x', egress: true, keyRef: null } : undefined), list: async () => ['cloud-a'] },
    usage: { add: async (r) => void usage.push(r) },
    audit: { record: (e) => void audits.push(e) },
    formats: compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]),
    backends: new Map([['sim', { egress: false }], ['openai-compatible', { egress: true }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  gw = await listenGateway(svc, { sim: { url }, 'openai-compatible': { url } }, 0, '127.0.0.1', (e) => void logs.push(e));
});
afterAll(async () => {
  await gw.close();
  await new Promise((r) => backend.close(r));
});

const post = (body: unknown, headers: Record<string, string> = auth) =>
  fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('REQ-MOD-001 网关接口（规格 013 AC1）', () => {
  it('lists the default and catalog models; refuses unknown paths, wrong methods and missing credentials', async () => {
    const list = (await (await fetch(`${gw.url}/v1/models`, { headers: auth })).json()) as { data: { id: string }[] };
    expect(list.data.map((m: { id: string }) => m.id)).toEqual(['guling-default', 'cloud-a']);
    expect((await fetch(`${gw.url}/v1/other`)).status).toBe(404);
    expect((await fetch(`${gw.url}/v1/chat/completions`, { headers: auth })).status).toBe(405);
    const anon = await post({ model: 'guling-default', messages: [] }, {});
    expect(anon.status).toBe(401);
    expect(await anon.json()).toEqual({ error: { type: 'authentication_error', code: 'invalid_credential', message: '模型凭据无效' } });
  });

  it('refuses malformed and oversized bodies without echoing them', async () => {
    const bad = await post('{"model": SYN12345678');
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain('SYN12345678');
    expect((await post({ messages: [] })).status).toBe(400);
    expect((await post({ model: 'm', pad: 'x'.repeat(BODY_LIMIT) })).status).toBe(413);
  });

  it('forwards to the backend with the backend model name; the response comes back; usage is metered', async () => {
    const r = await post({ model: 'guling-default', messages: [{ role: 'user', content: '你好' }] });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe('你好');
    expect(seen.at(-1)).toMatchObject({ model: 'sim-orchestrator' });
    expect(seenHeaders.at(-1)!.authorization).toBeUndefined(); // the instance credential stays at the gateway
    expect(usage.at(-1)).toMatchObject({ tenantId: T, model: 'guling-default', backend: 'sim', outcome: 'ok', promptTokens: 5, completionTokens: 1 });
  });

  it('2026-11-29 转发前把回复上限收紧到模型的上限（目录模型按模型名族缺省 8192，平台缺省模型 32768）；未超出的不动', async () => {
    expect((await post({ model: 'cloud-a', max_completion_tokens: 126_000, max_tokens: 200_000, messages: [{ role: 'user', content: '你好' }] })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ model: 'gpt-x', max_completion_tokens: 8192, max_tokens: 8192 });
    expect((await post({ model: 'cloud-a', max_completion_tokens: 512, messages: [{ role: 'user', content: '你好' }] })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ max_completion_tokens: 512 });
    expect(seen.at(-1)).not.toHaveProperty('max_tokens');
    expect((await post({ model: 'guling-default', max_completion_tokens: 126_000, messages: [{ role: 'user', content: '你好' }] })).status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ model: 'sim-orchestrator', max_completion_tokens: 32_768 });
  });

  it('streams through unchanged, asking the backend for usage, and meters it', async () => {
    const r = await post({ model: 'cloud-a', stream: true, messages: [{ role: 'user', content: '你好' }] });
    const text = await r.text();
    expect(text).toContain('你好');
    expect(text).toContain('[DONE]');
    expect(text).not.toContain('prompt_tokens'); // usage was the gateway's idea: not forwarded
    const asked = await (await post({ model: 'cloud-a', stream: true, stream_options: { include_usage: true }, messages: [] })).text();
    expect(asked).toContain('prompt_tokens');
    expect(seen.at(-1)).toMatchObject({ model: 'gpt-x', stream: true, stream_options: { include_usage: true } });
    expect(usage.at(-1)).toMatchObject({ model: 'cloud-a', egress: true, outcome: 'ok', promptTokens: 7, completionTokens: 2 });
  });
});

describe('REQ-EGR-002 出域拒绝（规格 013 AC4）', () => {
  it('an egress request with an identifier never reaches the backend; the error names the rule, not the text', async () => {
    const before = seen.length;
    const r = await post({ model: 'cloud-a', messages: [{ role: 'user', content: '病历号 SYN12345678' }] });
    expect(r.status).toBe(403);
    const body = await r.text();
    expect(JSON.parse(body)).toEqual({ error: { type: 'permission_error', code: 'egress_denied', message: '出域网关拒绝：内容含疑似真实标识（租户自定义标识）', rules: ['synth-mrn'] } });
    expect(body).not.toContain('SYN12345678');
    expect(seen.length).toBe(before);
    expect(usage.at(-1)).toMatchObject({ model: 'cloud-a', outcome: 'denied' });
    expect(audits.at(-1)).toMatchObject({ type: 'egress.denied' });
  });

  it('a 200 response that is not JSON is a 502, without its text and metered as an error', async () => {
    garbage = true;
    try {
      const r = await post({ model: 'guling-default', messages: [{ role: 'user', content: '模型输出片段' }] });
      expect(r.status).toBe(502);
      expect(await r.text()).not.toContain('模型输出片段');
      expect(usage.at(-1)).toMatchObject({ outcome: 'error' });
    } finally {
      garbage = false;
    }
  });

  it('a backend error is reported without its body and metered as an error', async () => {
    failBackend = true;
    try {
      const r = await post({ model: 'guling-default', messages: [{ role: 'user', content: '秘密内容' }] });
      expect(r.status).toBe(502);
      expect(await r.text()).not.toContain('秘密内容');
      expect(usage.at(-1)).toMatchObject({ outcome: 'error' });
      // The backend's status is logged for operators; its body (which echoes the request) never is.
      expect(logs.at(-1)).toMatchObject({ event: 'model.backend-status', status: 500, backend: 'sim' });
      expect(JSON.stringify(logs)).not.toContain('秘密内容');
    } finally {
      failBackend = false;
    }
  });
});
