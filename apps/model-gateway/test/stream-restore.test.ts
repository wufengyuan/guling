// Spec 022 AC8 / security review L7: with aliases active, every part of a streamed answer that can carry text is
// restored — non-data SSE lines, tool-call names and refusals included — or the stream is aborted.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import { AliasStreamRestorer, ModelGatewayService, compileFormats } from '@guling/core';
import { listenGateway, type Listening } from '../src/http.ts';
import { testSupervisor } from './supervisor-fixture.ts';
import { mintTestToken, testTokenKey } from './token.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const INSTANCE = 'g-stream-1';
const HANDLE = 'h_abcdefghijklmnopqrst';
let backend: Server;
let gw: Listening;
let mode: 'ok' | 'garbage' = 'ok';

beforeAll(async () => {
  backend = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const alias = /h_[a-z2-7]{20}/.exec(raw)![0];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`: note about ${alias}\n\n`);
      res.write(`event: message\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: `look_${alias.slice(0, 9)}`, arguments: '' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: alias.slice(9), arguments: `{"p":"${alias}"}` } }], refusal: `不能处理 ${alias}` }, finish_reason: 'tool_calls' }] })}\n\n`);
      if (mode === 'garbage') res.write(`data: not json ${alias}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
  const svc = new ModelGatewayService({
    suite: testSuite(), tokenKeys: KEY.keyFor,
    instances: { lookup: async (id) => (id === INSTANCE ? { tenantId: T, egressAllowed: true, instanceClass: 'space' } : undefined) },
    routes: { get: async () => ({ backend: 'cloud', backendModel: 'x', egress: true, keyRef: null }), list: async () => ['cloud-a'] },
    usage: { add: async () => undefined }, audit: { record: () => undefined }, formats: compileFormats([]),
    backends: new Map([['sim', { egress: false, auth: 'none', kind: 'sim' }], ['cloud', { egress: true, auth: 'none', kind: 'openai-compatible' }]]),
    defaultLocal: { backend: 'sim', model: 'x' }, supervisor: testSupervisor(),
  });
  gw = await listenGateway(svc, { cloud: { url }, sim: { url } }, 0, '127.0.0.1');
});
afterAll(async () => {
  await gw.close();
  await new Promise((r) => backend.close(r));
});

const stream = async () => {
  const r = await fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mintTestToken(KEY, INSTANCE, ['cloud-a'])}` }, body: JSON.stringify({ model: 'cloud-a', stream: true, messages: [{ role: 'user', content: `看 ${HANDLE}` }] }) });
  return r.text();
};

describe('REQ-DP-004 流式还原（规格 022 安全审查 L7）', () => {
  it('REQ-DP-004 流式非 data 行与工具名中的别名同样还原或中止', async () => {
    mode = 'ok';
    const text = await stream();
    expect(text).toContain(`: note about ${HANDLE}`);
    expect(text).toContain(`不能处理 ${HANDLE}`);
    const names = [...text.matchAll(/"name":"([^"]*)"/g)].map((m) => m[1]).join('');
    expect(names).toBe(`look_${HANDLE}`);
    expect(text).not.toMatch(/h_(?!abcdefghijklmnopqrst)[a-z2-7]{20}/);
    // An event the gateway cannot restore ends the stream: nothing unrestorable passes.
    mode = 'garbage';
    const cut = await stream();
    expect(cut).not.toContain('not json');
  });

  it('REQ-DP-004 流式工具名与拒答文本跨分片还原', () => {
    const map = new Map([['h_aaaaaaaaaaaaaaaaaaaa', HANDLE]]);
    const s = new AliasStreamRestorer(map);
    const a = s.restore({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'x_h_aaaaa' } }], refusal: '拒绝 h_aaaa' } }] }) as { choices: { delta: { tool_calls: { function: { name: string } }[]; refusal: string } }[] };
    const b = s.restore({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'aaaaaaaaaaaaaaa' } }], refusal: 'aaaaaaaaaaaaaaaa' }, finish_reason: 'stop' }] }) as typeof a;
    expect(a.choices[0]!.delta.tool_calls[0]!.function.name + b.choices[0]!.delta.tool_calls[0]!.function.name).toBe(`x_${HANDLE}`);
    expect(a.choices[0]!.delta.refusal + b.choices[0]!.delta.refusal).toBe(`拒绝 ${HANDLE}`);
  });
});
