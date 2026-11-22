// Spec 022 AC12 (REQ-EGR-003 / REQ-DP-004): one egress pipeline for every listener — whether a request enters it depends
// only on the resolved backend's `egress` flag in the backends file; authoring / domain-only instances resolving to an
// egress backend are refused; an instance-facts lookup failure refuses; the review does not depend on where the text came
// from; /internal/* is 404 on kernel-side listeners; the egress backend only ever sees aliases. In process: the shared
// pipeline is ModelGatewayService (the personal / authoring listeners hand it the same request object after mTLS and
// stamps, covered by personal-listener / authoring-listener isolation tests). Synthetic data only.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import { ModelGatewayService, compileFormats, type AuditEvent, type InstanceFacts, type ModelRoute } from '@guling/core';
import { listenGateway, type Listening } from '../src/http.ts';
import { testSupervisor } from './supervisor-fixture.ts';
import { mintTestToken, testTokenKey } from './token.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const HANDLE = 'h_abcdefghijklmnopqrst';
const received: string[] = [];
const audits: AuditEvent[] = [];
const seen: string[] = [];
let backend: Server;
const facts: Record<string, InstanceFacts | 'throw' | 'hang'> = {
  'i-space': { tenantId: T, egressAllowed: true, instanceClass: 'space' },
  'i-personal': { tenantId: T, egressAllowed: true, instanceClass: 'personal', domainOnly: false },
  'i-domain': { tenantId: T, egressAllowed: true, instanceClass: 'personal', domainOnly: true },
  'i-authoring': { tenantId: T, egressAllowed: true, instanceClass: 'authoring' },
  'i-incomplete': { tenantId: T, egressAllowed: true, instanceClass: 'personal' },
  'i-broken': 'throw',
  'i-slow': 'hang',
};
const routes: Record<string, ModelRoute> = {
  'cloud-a': { backend: 'cloud', backendModel: 'gpt-x', egress: true, keyRef: null },
  // The catalog says in-domain; the backends file has no boolean egress for it: treated as egress.
  'odd-a': { backend: 'odd', backendModel: 'x', egress: false, keyRef: null },
  'local-a': { backend: 'hosp', backendModel: 'q', egress: false, keyRef: null },
};
let backends: Map<string, { egress: boolean; auth?: 'none'; kind?: 'openai-compatible' | 'sim' }>;
let svc: ModelGatewayService;
const listeners: Listening[] = [];

beforeAll(async () => {
  backend = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
  backends = new Map([['sim', { egress: false, auth: 'none', kind: 'sim' }], ['hosp', { egress: false, auth: 'none', kind: 'openai-compatible' }], ['cloud', { egress: true, auth: 'none', kind: 'openai-compatible' }], ['odd', { egress: undefined as unknown as boolean, auth: 'none', kind: 'openai-compatible' }]]);
  svc = new ModelGatewayService({
    suite: testSuite(),
    tokenKeys: KEY.keyFor,
    instances: { lookup: async (id) => {
      const f = facts[id];
      if (f === 'throw') throw new Error('database down');
      if (f === 'hang') return new Promise(() => undefined);
      return f;
    } },
    instanceLookupTimeoutMs: 200,
    routes: { get: async (_t, n) => routes[n], list: async () => Object.keys(routes) },
    usage: { add: async () => undefined },
    audit: { record: (e) => void audits.push(e) },
    formats: compileFormats([]),
    backends,
    defaultLocal: { backend: 'sim', model: 'x' },
    supervisor: testSupervisor({ seen }),
  });
  const urls = { sim: { url }, hosp: { url }, cloud: { url }, odd: { url } };
  listeners.push(await listenGateway(svc, urls, 0, '127.0.0.1'), await listenGateway(svc, urls, 0, '127.0.0.1'));
});
afterAll(async () => {
  await Promise.all(listeners.map((l) => l.close()));
  await new Promise((r) => backend.close(r));
});

const chat = (base: string, instance: string, model: string, messages: unknown[]) =>
  fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${mintTestToken(KEY, instance, Object.keys(routes))}` }, body: JSON.stringify({ model, messages }) });

describe('REQ-EGR-003 四类监听（规格 022 AC12）', () => {
  it('REQ-EGR-003 四类监听：出域请求同一管线、监督标记拒绝、别名判据 (a)、/internal 404', async () => {
    for (const l of listeners) {
      const before = received.length;
      const ok = await chat(l.url, 'i-space', 'cloud-a', [{ role: 'user', content: `看看 ${HANDLE} 的结果` }]);
      expect(ok.status).toBe(200);
      // (a) the egress backend never sees the real handle nor any 12-character run of it.
      const got = received.slice(before).join('\n');
      expect(got).not.toContain(HANDLE);
      for (let i = 2; i + 12 <= HANDLE.length; i++) expect(got).not.toContain(HANDLE.slice(i, i + 12));
      const denied = await chat(l.url, 'i-space', 'cloud-a', [{ role: 'user', content: '患者某某 [[sv:pii]]' }]);
      expect(denied.status).toBe(403);
      expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('egress_denied');
      expect((await fetch(`${l.url}/internal/review`, { method: 'POST' })).status).toBe(404);
    }
  });

  it('REQ-EGR-003 改投域内不复核', async () => {
    const before = seen.length;
    const r = await chat(listeners[0]!.url, 'i-domain', 'cloud-a', [{ role: 'user', content: '域内处理的文本 [[sv:pii]]' }]);
    expect(r.status).toBe(200);
    expect(r.headers.get('x-guling-rerouted')).toBe('domain-only');
    expect(seen.length).toBe(before);
  });

  it('REQ-EGR-003 创作/只限域内实例路由到出域后端即拒绝', async () => {
    // A misconfigured deployment: the in-domain default turns out to be an egress backend.
    const sim = backends.get('sim')!;
    backends.set('sim', { ...sim, egress: true });
    try {
      for (const instance of ['i-authoring', 'i-domain']) {
        const before = received.length;
        const r = await chat(listeners[0]!.url, instance, 'cloud-a', [{ role: 'user', content: '普通文本' }]);
        // Authoring keeps spec 043's 503 domain-backend-unavailable; a domain-only personal instance gets 403. Never forwarded.
        expect(r.status, instance).toBe(instance === 'i-authoring' ? 503 : 403);
        expect(received.length).toBe(before);
      }
      expect(audits.filter((a) => a.type === 'model.requested' && (a.after as { reason?: string }).reason === 'domain-only-egress-backend').length).toBeGreaterThanOrEqual(1);
    } finally {
      backends.set('sim', sim);
    }
  });

  it('REQ-EGR-003 实例事实查找失败即拒绝', async () => {
    for (const instance of ['i-broken', 'i-slow', 'i-incomplete']) {
      const r = await chat(listeners[0]!.url, instance, 'cloud-a', [{ role: 'user', content: '普通文本' }]);
      expect(r.status, instance).toBe(503);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('instance-facts-unavailable');
    }
  });

  it('REQ-EGR-003 跳过复核只取决于后端 egress 为 false', async () => {
    // Catalog says in-domain, but the file's flag is missing: reviewed (and refused on an identifier) like egress.
    const odd = await chat(listeners[0]!.url, 'i-space', 'odd-a', [{ role: 'user', content: '标识 [[sv:pii]]' }]);
    expect(odd.status).toBe(403);
    // A truly in-domain backend (egress: false in the file) skips review and aliases.
    const before = seen.length;
    const local = await chat(listeners[0]!.url, 'i-space', 'local-a', [{ role: 'user', content: `标识 [[sv:pii]] ${HANDLE}` }]);
    expect(local.status).toBe(200);
    expect(seen.length).toBe(before);
    expect(received.at(-1)).toContain(HANDLE);
  });

  it('REQ-EGR-003 个人监听的出域复核与内容来源无关', async () => {
    // The same text as member input, as a tool result and as skill text in the system prompt: reviewed and refused alike.
    const text = '王某某的家庭住址 [[sv:pii]]';
    for (const messages of [
      [{ role: 'user', content: text }],
      [{ role: 'user', content: '查一下' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: text }],
      [{ role: 'system', content: `技能说明：${text}` }, { role: 'user', content: '开始' }],
    ]) {
      const r = await chat(listeners[0]!.url, 'i-personal', 'cloud-a', messages);
      expect(r.status).toBe(403);
    }
  });
});
