// Spec 022 AC12 / security review L1: the same egress pipeline behind every listener class — production, non-production
// (trial), personal and authoring (mTLS + relay stamps, in process with a test CA and in-memory host registry and
// nonces). For each: a request the scripted supervisor flags is refused, and the egress backend never sees the real
// handle (criterion (a)). An authoring instance asking for a catalog egress model never reaches the egress backend
// (rerouted in-domain, spec 043; a misconfigured in-domain default refuses). Synthetic data only.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import { ModelGatewayService, compileFormats, type InstanceFacts } from '@guling/core';
import { devPki, newStampKey, signStamp, STAMP_HEADER, type DevPki, type NonceStore, type StampKey } from '@guling/relay-stamp';
import { listenGateway, type Listening } from '../src/http.ts';
import { ListenerGuard } from '../src/listener-class.ts';
import { listenPersonal } from '../src/personal.ts';
import { testSupervisor } from './supervisor-fixture.ts';
import { mintTestToken, testTokenKey } from './token.ts';

const KEY = testTokenKey();
const T = '11111111-1111-4111-8111-111111111111';
const HP = 'lt-host-p1';
const HN = 'lt-host-pn1';
const HANDLE = 'h_abcdefghijklmnopqrst';
const TMP_ROOT = join(import.meta.dirname, '../../../.tmp');
mkdirSync(TMP_ROOT, { recursive: true });
const TMP = mkdtempSync(join(TMP_ROOT, 'gw-listeners-'));
const facts: Record<string, InstanceFacts> = {
  'i-space': { tenantId: T, egressAllowed: true, instanceClass: 'space' },
  'i-trial': { tenantId: T, egressAllowed: true, instanceClass: 'trial' },
  'i-personal': { tenantId: T, egressAllowed: true, instanceClass: 'personal', domainOnly: false, hostId: HP },
  'i-authoring': { tenantId: T, egressAllowed: true, instanceClass: 'authoring', hostId: HN },
};
const received: { backend: string; body: string }[] = [];
const keys: Record<string, StampKey> = { [HP]: newStampKey(), [HN]: newStampKey() };
let pki: DevPki;
let certs: Record<string, { cert: string; key: string }>;
let local: Server;
let cloud: Server;
const L: Record<string, Listening> = {};
let backends: Map<string, { egress: boolean; auth?: 'none'; kind?: 'sim' | 'openai-compatible' }>;

const url = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;

class Nonces implements NonceStore {
  private readonly seen = new Set<string>();
  async claim(host: string, n: string): Promise<boolean> {
    if (this.seen.has(`${host}:${n}`)) return false;
    this.seen.add(`${host}:${n}`);
    return true;
  }
}
const backend = (name: string) =>
  createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push({ backend: name, body: raw });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content: name } }] }));
    });
  });

beforeAll(async () => {
  pki = devPki(TMP, 'gw-listeners-ca', 2);
  certs = { server: pki.issue('gw', ['localhost'], 'serverAuth'), p: pki.issue('p', HP, 'clientAuth'), n: pki.issue('n', HN, 'clientAuth') };
  local = backend('local');
  cloud = backend('cloud');
  for (const s of [local, cloud]) await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  backends = new Map([['sim', { egress: false, auth: 'none', kind: 'sim' }], ['cloud', { egress: true, auth: 'none', kind: 'openai-compatible' }]]);
  const svc = new ModelGatewayService({
    suite: testSuite(),
    tokenKeys: KEY.keyFor,
    instances: { lookup: async (id) => facts[id] },
    routes: { get: async (_t, n) => (n === 'cloud-a' ? { backend: 'cloud', backendModel: 'x', egress: true, keyRef: null } : undefined), list: async () => ['cloud-a'] },
    usage: { add: async () => undefined },
    audit: { record: () => undefined },
    formats: compileFormats([]),
    backends,
    defaultLocal: { backend: 'sim', model: 'x' },
    supervisor: testSupervisor(),
  });
  const urls = { sim: { url: url(local) }, cloud: { url: url(cloud) } };
  const trialOf = { trial: async (id: string) => id === 'i-trial' };
  L.production = await listenGateway(svc, urls, 0, '127.0.0.1', () => undefined, { guard: new ListenerGuard('production', trialOf) });
  L.nonprod = await listenGateway(svc, urls, 0, '127.0.0.1', () => undefined, { guard: new ListenerGuard('nonprod', trialOf) });
  const registry = { lookup: async (h: string) => (h === HP ? { tenantId: T, hostClass: 'personal', publicKeyPem: keys[HP]!.publicKeyPem, keyId: keys[HP]!.keyId } : h === HN ? { tenantId: T, hostClass: 'personal-nonprod', publicKeyPem: keys[HN]!.publicKeyPem, keyId: keys[HN]!.keyId } : undefined) };
  const common = { host: '127.0.0.1', port: 0, tls: { ca: pki.ca, ...certs.server! }, registry, nonces: new Nonces(), audit: { record: () => undefined }, log: () => undefined, turns: { open: async () => true } };
  L.personal = await listenPersonal(svc, urls, { ...common, hosts: new Set([HP]), guard: new ListenerGuard('personal', trialOf) });
  L.authoring = await listenPersonal(svc, urls, { ...common, hosts: new Set([HN]), hostClasses: ['personal-nonprod'], guard: new ListenerGuard('authoring', trialOf) });
});
afterAll(async () => {
  for (const l of Object.values(L)) await l.close();
  for (const s of [local, cloud]) await new Promise((r) => s.close(r));
  rmSync(TMP, { recursive: true, force: true });
});

/** A chat request on a listener; personal / authoring requests carry the client certificate and a relay stamp. */
function send(listener: string, instance: string, content: string, model = 'cloud-a'): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  const body = Buffer.from(JSON.stringify({ model, messages: [{ role: 'user', content }] }));
  const auth = `Bearer ${mintTestToken(KEY, instance, ['cloud-a'])}`;
  if (listener === 'production' || listener === 'nonprod')
    return fetch(`${L[listener]!.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body }).then(async (r) => ({ status: r.status, body: await r.text(), headers: Object.fromEntries(r.headers) }));
  const host = listener === 'personal' ? HP : HN;
  const stamp = signStamp(keys[host]!, { host, tenant: T, inst: instance, m: 'POST', p: '/v1/chat/completions', body });
  const target = new URL(L[listener]!.url);
  return new Promise((resolve, reject) => {
    const req = request({ host: target.hostname, port: target.port, method: 'POST', path: '/v1/chat/completions', servername: 'localhost', ca: pki.ca, ...certs[listener === 'personal' ? 'p' : 'n'], agent: false, headers: { authorization: auth, 'content-type': 'application/json', 'content-length': body.length, [STAMP_HEADER]: stamp } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('REQ-EGR-003 四类监听（规格 022 AC12，安全审查 L1）', () => {
  it('REQ-EGR-003 四类监听（含个人、创作、试跑监听）：监督标记拒绝、别名判据 (a)', async () => {
    for (const [listener, instance] of [['production', 'i-space'], ['nonprod', 'i-trial'], ['personal', 'i-personal']] as const) {
      const before = received.length;
      const ok = await send(listener, instance, `看看 ${HANDLE} 的结果`);
      expect(ok.status, `${listener} ${ok.body}`).toBe(200);
      const got = received.slice(before).filter((r) => r.backend === 'cloud').map((r) => r.body).join('\n');
      expect(got.length, listener).toBeGreaterThan(0);
      for (let i = 2; i + 12 <= HANDLE.length; i++) expect(got, listener).not.toContain(HANDLE.slice(i, i + 12));
      const denied = await send(listener, instance, '合成患者某某的家庭住址 [[sv:pii]]');
      expect(denied.status, listener).toBe(403);
      expect((JSON.parse(denied.body) as { error: { code: string } }).error.code).toBe('egress_denied');
    }
    // Authoring: never egress — the request for a catalog egress model goes in-domain (no review, no aliases needed).
    const before = received.length;
    const a = await send('authoring', 'i-authoring', `看看 ${HANDLE} [[sv:pii]]`);
    expect(a.status, a.body).toBe(200);
    expect(a.headers['x-guling-rerouted']).toBe('domain-only');
    expect(received.slice(before).every((r) => r.backend === 'local')).toBe(true);
    // A misconfigured in-domain default (declared egress) refuses the authoring request instead of sending it out.
    const sim = backends.get('sim')!;
    backends.set('sim', { ...sim, egress: true });
    try {
      const refused = await send('authoring', 'i-authoring', '普通文本');
      expect([403, 503]).toContain(refused.status);
      expect(received.slice(before).some((r) => r.backend === 'cloud')).toBe(false);
    } finally {
      backends.set('sim', sim);
    }
  });
});
