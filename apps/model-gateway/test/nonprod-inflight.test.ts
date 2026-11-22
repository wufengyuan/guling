// Spec 038 design 8: a nonprod (trial) instance gets at most 8 concurrent requests on the kernel-np listener.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats } from '@guling/core';
import { listenGateway, type Listening } from '../src/http.ts';
import { ListenerGuard, NONPROD_INFLIGHT } from '../src/listener-class.ts';
import { mintTestToken, testTokenKey } from './token.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const TRIAL_A = 'g11111111-abcdef02-a1b2c4';
const TRIAL_B = 'g11111111-abcdef02-a1b2c5';
let backend: Server;
let gw: Listening;
let hold = true;
const waiting: (() => void)[] = [];

beforeAll(async () => {
  backend = createServer((req, res) => {
    req.resume();
    const answer = () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    req.on('end', () => {
      if (hold) waiting.push(answer);
      else answer();
    });
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    instances: { lookup: async () => ({ tenantId: T, egressAllowed: false }) },
    routes: { get: async () => undefined, list: async () => [] },
    usage: { add: async () => undefined },
    audit: { record: () => undefined },
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  gw = await listenGateway(svc, { sim: { url } }, 0, '127.0.0.1', () => undefined, { guard: new ListenerGuard('nonprod', { trial: async () => true }) });
});
afterAll(async () => {
  hold = false;
  for (const w of waiting.splice(0)) w();
  await gw.close();
  await new Promise((r) => backend.close(r));
});

const chat = (id: string) => fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${mintTestToken(KEY, id, ['guling-default'])}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'guling-default', messages: [] }) });

describe('NFR-AVL-001 非生产实例并发上限（规格 038 设计第 8 节）', () => {
  it('NFR-AVL-001 非生产实例并发超限 429', async () => {
    expect(NONPROD_INFLIGHT).toBe(8);
    const held = Array.from({ length: 8 }, () => chat(TRIAL_A));
    await expect.poll(() => waiting.length, { timeout: 5000 }).toBe(8);
    // The ninth concurrent request of the same instance: 429 instance-busy; another instance is unaffected.
    const busy = await chat(TRIAL_A);
    expect(busy.status).toBe(429);
    expect(((await busy.json()) as { error: { code: string } }).error.code).toBe('instance-busy');
    const other = chat(TRIAL_B);
    await expect.poll(() => waiting.length, { timeout: 5000 }).toBe(9);
    // Slots are returned when responses end.
    hold = false;
    for (const w of waiting.splice(0)) w();
    expect((await Promise.all([...held, other])).map((r) => r.status)).toEqual(Array(9).fill(200));
    expect((await chat(TRIAL_A)).status).toBe(200);
  });
});
