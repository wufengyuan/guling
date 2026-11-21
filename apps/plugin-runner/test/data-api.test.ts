// Spec 044 AC7 / AC12 (runner unit): the control listener binds only DATA_RUNNER_LISTEN; client certificate identity and
// control key / one-time call token per path; `jti` never replays; only `typ: data-call` (a `data-claims` token is 401);
// another tenant 403; /v1/state reports interface addresses and control subnets; the development carve-out marker stops
// startup outside compose-dev. Synthetic keys only.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Ed25519TokenSigner } from '@guling/crypto';
import { DataApi } from '../src/data/api.ts';
import { parseDataRunnerConfig } from '../src/data/config.ts';
import { readInterfaces } from '../src/data/interfaces.ts';
import type { SandboxManager } from '../src/data/sandboxes.ts';
import type { Installer } from '../src/data/install.ts';

const TENANT = '11111111-1111-4111-8111-111111111111';
const INSTALL = '22222222-2222-4222-8222-222222222222';
const KEY = 'sb-abcdefghijklmnopqrst';
const control = Buffer.from(randomBytes(32).toString('base64url'));
const callKey = Ed25519TokenSigner.generate('data-plane-call');
const claimsKey = Ed25519TokenSigner.generate('data-plane-call');
let server: Server;
let base = '';
const calls: string[] = [];

beforeAll(async () => {
  const sandboxes = {
    installOf: (k: string) => (k === KEY ? INSTALL : undefined),
    views: () => [{ sandboxKey: KEY, installId: INSTALL, archiveSha256: 'a'.repeat(64), server: 'synthh', state: 'ready', transport: 'http', restarts: 0, credentialLeaks: 0, connections: 0 }],
    tools: async () => [{ name: 't', signatureSha256: 'a'.repeat(64), tooLarge: false }],
    call: async (_k: string, tool: string) => (calls.push(tool), { content: [], isError: false }),
  } as unknown as SandboxManager;
  const api = new DataApi({
    runnerId: 'data-runner-t1', tenantId: TENANT, bootNonce: 'boot', sandboxStatus: () => 'gvisor', controlKey: control, verifier: callKey,
    installer: {} as Installer, sandboxes, interfaces: () => ({ addresses: ['172.30.140.20', '172.30.141.20'], controlSubnets: ['172.30.140.0/24'] }),
    resolve: async () => ({ a: ['10.213.1.10'], aaaa: [] }),
    identityOf: (req: IncomingMessage) => (req.headers['x-test-identity'] as string | undefined) || undefined,
    recycle: () => undefined, log: () => undefined,
  });
  server = createServer((req, res) => void api.handle(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const req = (method: string, path: string, o: { identity?: string; auth?: string; body?: unknown } = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(o.identity ? { 'x-test-identity': o.identity } : {}), ...(o.auth ? { authorization: `Bearer ${o.auth}` } : {}), 'content-type': 'application/json' }, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) });
const token = (o: Record<string, unknown> = {}, signer = callKey) => signer.sign({ sub: 'data-plane', aud: INSTALL, iss: 'guling-data-plane', typ: 'data-call', tenantId: TENANT, sandboxKey: KEY, jti: randomUUID(), ...o }, 60);

describe('AC7 运行器控制与调用接口', () => {
  it('REQ-DP-010 运行器的控制监听只在控制网络地址上，证书身份中的租户被核对', async () => {
    expect((await req('GET', '/v1/state', { identity: 'server', auth: control.toString() })).status).toBe(200);
    expect((await req('GET', '/v1/state', { identity: 'data-plane', auth: control.toString() })).status).toBe(401);
    expect((await req('GET', '/v1/state', { identity: 'server', auth: 'wrong' })).status).toBe(401);
    expect((await req('GET', '/v1/state', {})).status).toBe(401);
    const state = await (await req('GET', '/v1/state', { identity: 'server', auth: control.toString() })).json();
    expect(state).toMatchObject({ runnerId: 'data-runner-t1', tenantId: TENANT, interfaceAddresses: ['172.30.140.20', '172.30.141.20'], controlSubnets: ['172.30.140.0/24'] });
    // Configuration: only an explicit control address, never 0.0.0.0 or loopback.
    const env = { RUNNER_ID: 'data-runner-t1', RUNNER_TENANT_ID: TENANT, GULING_DEPLOYMENT: 'compose-dev', GULING_DEV_DATA_CARVEOUT: '1', DATA_ALWAYS_DENY: '172.30.0.0/24' };
    expect(parseDataRunnerConfig({ ...env, DATA_RUNNER_LISTEN: '172.30.140.20:8443' })).toMatchObject({ listenHost: '172.30.140.20', listenPort: 8443 });
    for (const bad of ['0.0.0.0:8443', '127.0.0.1:8443', ':8443', 'runner:8443']) expect(() => parseDataRunnerConfig({ ...env, DATA_RUNNER_LISTEN: bad }), bad).toThrow(/DATA_RUNNER_LISTEN/);
    expect(() => parseDataRunnerConfig({ ...env, RUNNER_TENANT_ID: 'x', DATA_RUNNER_LISTEN: '172.30.140.20:8443' })).toThrow(/RUNNER_TENANT_ID/);
    expect(readInterfaces('172.30.140.20', () => ({ eth0: [{ address: '172.30.140.20', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null }], eth1: [{ address: '172.30.141.20', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null }] }))).toEqual({ addresses: ['172.30.140.20', '172.30.141.20'], controlSubnets: ['172.30.140.0/24'] });
  });

  it('REQ-DP-010 调用令牌：只接受 data-call、jti 不可重放、他租户与他安装 403', async () => {
    const t = token();
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: t, body: { tool: 'count_by_ward', arguments: {} } })).status).toBe(200);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: t, body: { tool: 'count_by_ward', arguments: {} } })).status).toBe(401);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: token({ typ: 'data-claims' }), body: { tool: 'x', arguments: {} } })).status).toBe(401);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: token({}, claimsKey), body: { tool: 'x', arguments: {} } })).status).toBe(401);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: token({ tenantId: '33333333-3333-4333-8333-333333333333' }), body: { tool: 'x', arguments: {} } })).status).toBe(403);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: token({ aud: '44444444-4444-4444-8444-444444444444' }), body: { tool: 'x', arguments: {} } })).status).toBe(403);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: token({ sandboxKey: 'sb-zzzzzzzzzzzzzzzzzzzz' }), body: { tool: 'x', arguments: {} } })).status).toBe(403);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'server', auth: token(), body: { tool: 'x', arguments: {} } })).status).toBe(401);
    expect((await req('GET', `/v1/sandboxes/${KEY}/tools-live`, { identity: 'data-plane', auth: token() })).status).toBe(200);
    // Control paths never accept a call token, and the call path never the control key.
    expect((await req('GET', `/v1/sandboxes/${KEY}/tools`, { identity: 'data-plane', auth: token() })).status).toBe(401);
    expect((await req('POST', `/v1/sandboxes/${KEY}/call`, { identity: 'data-plane', auth: control.toString(), body: { tool: 'x', arguments: {} } })).status).toBe(401);
    expect(calls).toEqual(['count_by_ward']);
  });

  it('REQ-DP-009 运行器报告支持的传输与每个沙箱的传输', async () => {
    const state = (await (await req('GET', '/v1/state', { identity: 'server', auth: control.toString() })).json()) as { transports: string[]; sandboxes: { transport: string }[] };
    expect(state.transports).toEqual(['stdio', 'http']);
    expect(state.sandboxes.map((x) => x.transport)).toEqual(['http']);
  });

  it('REQ-DP-009 开发例外标记在 GULING_DEPLOYMENT 不是 compose-dev 时即拒绝启动', () => {
    const env = { RUNNER_ID: 'data-runner-t1', RUNNER_TENANT_ID: TENANT, DATA_RUNNER_LISTEN: '172.30.140.20:8443', DATA_ALWAYS_DENY: '172.30.0.0/24' };
    expect(() => parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'compose-prod', GULING_DEV_DATA_CARVEOUT: '1' })).toThrow(/only allowed/);
    expect(() => parseDataRunnerConfig({ ...env })).toThrow(/GULING_DEPLOYMENT/);
    expect(() => parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'k8s', DATA_ALWAYS_DENY: '' })).toThrow(/DATA_ALWAYS_DENY/);
    expect(parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'k8s' }).deniedDeployment).toEqual(['172.30.0.0/24']);
    // Security review L4: the carve-out marker also requires the deployment ranges.
    expect(() => parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'compose-dev', GULING_DEV_DATA_CARVEOUT: '1', DATA_ALWAYS_DENY: '' })).toThrow(/DATA_ALWAYS_DENY/);
    expect(parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'compose-dev', DATA_ALWAYS_DENY: '' }).deniedDeployment).toEqual([]);
    // Supervised container limits (no nsdelegate, R102) only in the development compose.
    expect(parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'compose-dev', RUNNER_CGROUP_ROOT_LIMITS: 'supervised' }).rootLimits).toBe('supervised');
    expect(() => parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'k8s', RUNNER_CGROUP_ROOT_LIMITS: 'supervised' })).toThrow(/compose-dev/);
    expect(parseDataRunnerConfig({ ...env, GULING_DEPLOYMENT: 'k8s' }).rootLimits).toBe('strict');
  });
});
