// Spec 039 AC5 / AC9: the data plane's personal MCP listener — mTLS client identity, relay stamps with shared nonces,
// the transport turn gate (batch, method allowlist, GET / DELETE), other-instance credentials and the manifest check.
// Synthetic data only.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialService, ToolBusService, type AuditEvent, type ToolContext, type ToolDescriptor } from '@guling/core';
import { sha256Hex, testSuite } from '@guling/crypto';
import { devPki, newStampKey, personalListenerConfig, signStamp, STAMP_HEADER, type DevPki, type HostRegistry, type NonceStore, type StampKey } from '@guling/relay-stamp';
import { MemoryCredentialStore } from '../../../packages/core/test/fakes.ts';
import { ASK_USER } from '../src/catalog.ts';
import { listenerContexts } from '../src/listener-class.ts';
import { listenMcpPersonal, type Listening } from '../src/mcp.ts';

const T = '11111111-1111-4111-8111-111111111111';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SPACE = '33333333-3333-4333-8333-333333333333';
const H1 = 'runtime-dsh-p1';
const H2 = 'runtime-dsh-p2';
const TOOLS: ToolDescriptor[] = [ASK_USER, { name: 'synth_ward_list', connector: 'synth', tool: 'ward_list', title: '病区列表', kind: 'read', level: 'L1' }];
const TMP_ROOT = join(import.meta.dirname, '../../../.tmp');
mkdirSync(TMP_ROOT, { recursive: true });
const TMP = mkdtempSync(join(TMP_ROOT, 'dp-personal-'));
let pki: DevPki;
const certs: Record<string, { cert: string; key: string }> = {};
const keys: Record<string, StampKey> = { [H1]: newStampKey(), [H2]: newStampKey() };
const byHash = new Map<string, ToolContext>();
const creds = { inTurn: '', outTurn: '', other: '' };
const audits: AuditEvent[] = [];
const connectorCalls: string[] = [];
const listeners: Listening[] = [];
let a = '';
let b = '';

class SharedNonces implements NonceStore {
  readonly seen = new Set<string>();
  async claim(host: string, n: string): Promise<boolean> {
    if (this.seen.has(`${host}:${n}`)) return false;
    this.seen.add(`${host}:${n}`);
    return true;
  }
}

beforeAll(async () => {
  pki = devPki(TMP, 'dp-test-ca', 2);
  certs.server = pki.issue('dp', ['data-plane.kernel-p1', 'localhost'], 'serverAuth');
  certs.h1 = pki.issue('h1', H1, 'clientAuth');
  certs.h2 = pki.issue('h2', H2, 'clientAuth');
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const mk = async (sessionId: string, instanceId: string, turnActive: boolean) => {
    const c = await credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId, instanceId, parentSessionId: null });
    byHash.set(sha256Hex(c), {
      ctx: { tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId, instanceId, parentSessionId: null },
      purpose: 'clinical', spaceRoles: ['doctor'], config: { toolAllowlist: { doctor: ['synth_ward_list'] }, defaultScope: 'own' }, regularMember: true,
      presetKind: null, instanceTrial: false, instanceClass: 'personal', hostId: H1, domainOnly: false, turnActive,
    });
    return c;
  };
  creds.inTurn = await mk('44444444-4444-4444-8444-444444444441', 'pi-dp-aaaa', true);
  creds.outTurn = await mk('44444444-4444-4444-8444-444444444442', 'pi-dp-aaaa', false);
  creds.other = await mk('44444444-4444-4444-8444-444444444443', 'pi-dp-bbbb', true);
  const audit = { record: (e: AuditEvent) => void audits.push(e) };
  const contexts = listenerContexts({ lookup: async (h) => byHash.get(h) }, 'personal', audit, () => undefined);
  const bus = new ToolBusService({
    contexts, credentials, tenancy: {} as never, sessions: { get: () => Promise.reject(new Error('unused')) }, configs: { read: () => Promise.reject(new Error('unused')) },
    catalog: { list: () => TOOLS, get: (n) => TOOLS.find((t) => t.name === n) },
    connectors: { call: async (_c, tool) => (connectorCalls.push(tool), { structured: { wards: ['合成病区'] }, text: '' }) },
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined }, writes: { insert: async () => undefined, get: async () => undefined, transition: async () => false }, audit,
  });
  const registry: HostRegistry = { lookup: async (h) => (keys[h] === undefined ? undefined : { tenantId: T, hostClass: 'personal', publicKeyPem: keys[h]!.publicKeyPem, keyId: keys[h]!.keyId }) };
  const nonces = new SharedNonces();
  for (let i = 0; i < 2; i++) listeners.push(await listenMcpPersonal(bus, { host: '127.0.0.1', port: 0, tls: { ca: pki.ca, ...certs.server! }, hosts: new Set([H1, H2]), contexts, registry, nonces, audit, log: () => undefined }));
  a = listeners[0]!.url.replace(/\/mcp$/, '');
  b = listeners[1]!.url.replace(/\/mcp$/, '');
});
afterAll(async () => {
  for (const l of listeners) await l.close();
  rmSync(TMP, { recursive: true, force: true });
});

interface Req { peekMs?: number; base?: string; method?: string; inst?: string; cred?: string; body?: unknown; raw?: string; client?: string; stamp?: string | null; stampHost?: string }
const send = (r: Req): Promise<{ status: number; text: string; stamp: string }> => {
  const method = r.method ?? 'POST';
  const path = `/mcp/i/${r.inst ?? 'pi-dp-aaaa'}`;
  const body = Buffer.from(r.raw ?? (r.body === undefined ? '' : JSON.stringify(r.body)));
  const host = r.stampHost ?? H1;
  const stamp = r.stamp === null ? undefined : (r.stamp ?? signStamp(keys[host]!, { host, tenant: T, inst: r.inst ?? 'pi-dp-aaaa', m: method, p: path, body }));
  const url = new URL(r.base ?? a);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, method, path, servername: 'localhost', ca: pki.ca, ...certs[r.client ?? 'h1']!, agent: false, headers: { 'x-guling-session': r.cred ?? creds.inTurn, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': body.length, ...(stamp === undefined ? {} : { [STAMP_HEADER]: stamp }) } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text, stamp: stamp ?? '' }));
      // An SSE stream (MCP GET) stays open: look at what arrives for a while, then close it.
      if (r.peekMs !== undefined) setTimeout(() => {
        req.destroy();
        resolve({ status: res.statusCode ?? 0, text, stamp: stamp ?? '' });
      }, r.peekMs);
    });
    req.on('error', reject);
    req.end(body);
  });
};
const rpc = (method: string, params: unknown = {}, id: number | undefined = 1) => ({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params });
const INIT = rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'synthetic', version: '0' } });

describe('NFR-SEC-008 数据平面个人监听（规格 039 AC5、AC9）', () => {
  it('REQ-EGR-005 标注核对：缺失、伪造、宿主不符与重放被拒', async () => {
    expect((await send({ body: INIT })).status).toBe(200);
    expect(JSON.parse((await send({ body: INIT, stamp: null })).text)).toMatchObject({ code: 'stamp-missing' });
    expect((await send({ body: INIT, stamp: 'eyJ2IjoxfQ.AAAA' })).status).toBe(403);
    expect(JSON.parse((await send({ body: INIT, client: 'h2' })).text)).toMatchObject({ code: 'stamp-host-mismatch' });
    const first = await send({ body: rpc('tools/list') });
    expect(first.status).toBe(200);
    expect(JSON.parse((await send({ body: rpc('tools/list'), stamp: first.stamp })).text)).toMatchObject({ code: 'stamp-replayed' });
    expect(audits.filter((x) => x.type === 'tool.stamp-rejected').length).toBeGreaterThanOrEqual(4);
  });

  it('REQ-EGR-005 跨副本重放被共享随机数拒绝', async () => {
    const r = await send({ body: rpc('tools/list') });
    expect(r.status).toBe(200);
    expect(JSON.parse((await send({ base: b, body: rpc('tools/list'), stamp: r.stamp })).text)).toMatchObject({ code: 'stamp-replayed' });
  });

  it('NFR-SEC-008 回合内的批量请求被拒', async () => {
    const r = await send({ body: [rpc('tools/call', { name: 'synth_ward_list', arguments: {} }), rpc('tools/call', { name: 'synth_ward_list', arguments: {} }, 2)] });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.text)).toMatchObject({ code: 'batch-refused' });
    expect((await send({ raw: '{"not":"jsonrpc"}' })).status).toBe(400);
    expect((await send({ raw: 'not json' })).status).toBe(400);
  });

  it('NFR-SEC-008 回合外的未知方法被拒', async () => {
    for (const m of ['resources/list', 'prompts/get', 'sampling/createMessage', 'tools/call']) {
      const r = await send({ cred: creds.outTurn, body: rpc(m) });
      expect(r.status, m).toBe(409);
      expect(JSON.parse(r.text)).toMatchObject({ code: 'method-refused' });
    }
    // Inside a turn an unknown method is still refused.
    expect((await send({ body: rpc('resources/list') })).status).toBe(409);
  });

  it('NFR-SEC-008 回合外 tools/call 被拒而 tools/list 放行', async () => {
    const before = connectorCalls.length;
    expect((await send({ cred: creds.outTurn, body: rpc('tools/call', { name: 'synth_ward_list', arguments: {} }) })).status).toBe(409);
    const list = await send({ cred: creds.outTurn, body: rpc('tools/list') });
    expect(list.status).toBe(200);
    expect(list.text).toContain('synth_ward_list');
    expect((await send({ cred: creds.outTurn, body: rpc('ping') })).status).toBe(200);
    const inTurn = await send({ body: rpc('tools/call', { name: 'synth_ward_list', arguments: {} }) });
    expect(inTurn.status).toBe(200);
    expect(inTurn.text).toContain('合成病区');
    expect(connectorCalls.length).toBe(before + 1);
  });

  it('NFR-SEC-008 回合外 MCP GET 与 DELETE 放行、带请求体即拒且不携带工具结果', async () => {
    const before = connectorCalls.length;
    for (const method of ['GET', 'DELETE']) {
      const ok = await send({ cred: creds.outTurn, method, peekMs: 500 });
      expect([400, 403, 409], method).not.toContain(ok.status);
      expect(ok.text).not.toContain('合成病区');
      const withBody = await send({ cred: creds.outTurn, method, body: rpc('tools/call', { name: 'synth_ward_list', arguments: {} }) });
      expect(withBody.status, method).toBe(400);
      expect(JSON.parse(withBody.text)).toMatchObject({ code: 'body-refused' });
    }
    expect(connectorCalls.length).toBe(before);
  });

  it('NFR-SEC-008 以他实例凭据调用被拒', async () => {
    // Instance B's credential on instance A's path (stamped for A's path by the relay of A).
    expect((await send({ cred: creds.other, body: rpc('tools/list') })).status).toBe(401);
    // Instance B's credential on its own path but through host H1's relay: the stamp names A.
    expect((await send({ cred: creds.other, inst: 'pi-dp-bbbb', body: rpc('tools/list'), stamp: signStamp(keys[H1]!, { host: H1, tenant: T, inst: 'pi-dp-aaaa', m: 'POST', p: '/mcp/i/pi-dp-bbbb', body: Buffer.from(JSON.stringify(rpc('tools/list'))) }) })).status).toBe(403);
  });

  it('REQ-EGR-005 登记宿主列表与配置不一致即启动失败', () => {
    const manifest = join(TMP, 'personal-hosts.json');
    writeFileSync(manifest, JSON.stringify({ v: 1, hosts: [{ id: H1, network: 'kernel-p1' }, { id: H2, network: 'kernel-p2' }] }));
    const env = { MCP_HOSTS_P: '172.30.22.41', PERSONAL_HOSTS_MANIFEST: manifest, PERSONAL_TLS_CA_FILE: join(TMP, 'dp-test-ca.pem'), PERSONAL_TLS_CERT_FILE: join(TMP, 'dp-test-ca.pem'), PERSONAL_TLS_KEY_FILE: join(TMP, 'dp-test-ca.key'), VALKEY_URL: 'redis://valkey:6379', VALKEY_STAMP_PASSWORD: 'synthetic' };
    expect(personalListenerConfig({ ...env, PERSONAL_HOSTS: `${H1},${H2}` }, 'MCP_HOSTS_P', 'MCP_PORT_P', 8094)?.port).toBe(8094);
    expect(() => personalListenerConfig({ ...env, PERSONAL_HOSTS: H1 }, 'MCP_HOSTS_P', 'MCP_PORT_P', 8094)).toThrow(/manifest/);
  });
});
