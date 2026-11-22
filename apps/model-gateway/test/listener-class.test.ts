// Spec 038 design 8 (ADR-0043): the kernel-np listener serves trial instances only, the kernel listener space
// instances only; a mismatch is refused like an invalid credential and alerted.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats } from '@guling/core';
import { listenGateway, type Listening } from '../src/http.ts';
import { ListenerGuard } from '../src/listener-class.ts';
import { mintTestToken, testTokenKey } from './token.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const KEY = testTokenKey();
const SPACE = 'g11111111-abcdef01-a1b2c3';
const TRIAL = 'g11111111-abcdef02-a1b2c4';
const UNKNOWN_CLASS = 'g11111111-abcdef03-a1b2c5';
const live = new Set([SPACE, TRIAL, UNKNOWN_CLASS]);
const trialOf = new Map<string, boolean>([
  [SPACE, false],
  [TRIAL, true],
]);
const logs: Record<string, unknown>[] = [];
let backend: Server;
let prod: Listening;
let np: Listening;
const log = (e: Record<string, unknown>) => void logs.push(e);
const bearer = (id: string) => ({ authorization: `Bearer ${mintTestToken(KEY, id, ['guling-default'])}` });

beforeAll(async () => {
  backend = createServer((req, res) => {
    req.resume();
    req.on('end', () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })));
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(backend.address() as AddressInfo).port}/v1`;
  const svc = new ModelGatewayService({
    tokenKeys: KEY.keyFor,
    instances: { lookup: async (id) => (live.has(id) ? { tenantId: T, egressAllowed: false } : undefined) },
    routes: { get: async () => undefined, list: async () => [] },
    usage: { add: async () => undefined },
    audit: { record: () => undefined },
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
  });
  const source = { trial: async (id: string) => trialOf.get(id) };
  prod = await listenGateway(svc, { sim: { url } }, 0, '127.0.0.1', log, { guard: new ListenerGuard('production', source, { log }) });
  np = await listenGateway(svc, { sim: { url } }, 0, '127.0.0.1', log, { guard: new ListenerGuard('nonprod', source, { log }) });
});
afterAll(async () => {
  await prod.close();
  await np.close();
  await new Promise((r) => backend.close(r));
});

const chat = (gw: Listening, id: string) => fetch(`${gw.url}/v1/chat/completions`, { method: 'POST', headers: { ...bearer(id), 'content-type': 'application/json' }, body: JSON.stringify({ model: 'guling-default', messages: [{ role: 'user', content: 'hi' }] }) });
const models = (gw: Listening, id: string) => fetch(`${gw.url}/v1/models`, { headers: bearer(id) });

describe('NFR-SEC-001 监听类别（规格 038 设计第 8 节）', () => {
  it('NFR-SEC-001 监听类别与实例类别不一致即拒绝', async () => {
    // Matching class: served.
    expect((await chat(prod, SPACE)).status).toBe(200);
    expect((await chat(np, TRIAL)).status).toBe(200);
    expect((await models(np, TRIAL)).status).toBe(200);
    // Mismatch in either direction (and an instance whose class is unknown): 401 exactly like an invalid credential.
    const invalid = await (await fetch(`${prod.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer glm3_nope', 'content-type': 'application/json' }, body: '{"model":"guling-default"}' })).json();
    for (const [gw, id] of [
      [prod, TRIAL],
      [np, SPACE],
      [np, UNKNOWN_CLASS],
      [prod, UNKNOWN_CLASS],
    ] as const) {
      const res = await chat(gw, id);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(invalid);
      expect((await models(gw, id)).status).toBe(401);
    }
    // Alerted with the listener and the instance class, never the credential.
    const alerts = logs.filter((e) => e.event === 'model.listener-mismatch');
    expect(alerts[0]).toMatchObject({ level: 'alert', instanceId: TRIAL, listener: 'production', instanceClass: 'nonprod' });
    expect(alerts.find((e) => e.instanceId === SPACE)).toMatchObject({ listener: 'nonprod', instanceClass: 'production' });
    expect(JSON.stringify(logs)).not.toContain('glm3_');
  });
});
