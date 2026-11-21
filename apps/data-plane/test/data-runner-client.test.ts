// Spec 044 AC7 / AC13 (data plane unit, real TLS on loopback): the runner is chosen by the mount's runner id, its pinned
// tenant must match the mount's and be named in its server certificate; a redirect is a failure; the call token is
// `typ: data-call` for the install; `structuredContent` comes back as raw text (lossless numbers). Synthetic keys only.
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataInvokerError, dataPlugins } from '@guling/core';
import { Ed25519TokenSigner } from '@guling/crypto';
import { testPki } from '../../../packages/secrets/test/test-pki.ts';
import { DataRunnerClient } from '../src/data-runner-client.ts';

const T = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const INSTALL = '33333333-3333-4333-8333-333333333333';
const KEY = 'sb-abcdefghijklmnopqrst';
const pki = testPki();
const client = pki.leaf({ cn: 'data-plane' });
const signer = Ed25519TokenSigner.generate('data-plane');
const seen: { auth?: string; url?: string } = {};
let mode: 'ok' | 'redirect' = 'ok';

function runnerServer(tenant: string): Promise<{ server: Server; url: string }> {
  const leaf = pki.leaf({ cn: 'data-runner', dns: ['localhost', dataPlugins.runnerTenantSan(tenant)], ips: ['127.0.0.1'] });
  const server = createServer({ key: leaf.keyPem, cert: leaf.certPem, ca: pki.ca.certPem, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3' }, (req, res) => {
    seen.auth = req.headers.authorization;
    seen.url = req.url;
    if (mode === 'redirect') return void res.writeHead(302, { location: 'https://169.254.169.254/' }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ content: [{ type: 'text', text: '{"n":1}' }], structuredContentText: '{"id":110105199001011234,"x":1.10105199001011e17}', isError: false }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `https://localhost:${(server.address() as AddressInfo).port}` })));
}

let good: { server: Server; url: string };
let wrong: { server: Server; url: string };
beforeAll(async () => {
  good = await runnerServer(T);
  wrong = await runnerServer(U);
});
afterAll(() => {
  good.server.close();
  wrong.server.close();
});

const clientFor = (runners: dataPlugins.DataRunnerRef[]) => new DataRunnerClient({ runners, tls: { ca: pki.ca.certPem, cert: client.certPem, key: client.keyPem }, signer, timeoutMs: 5_000 });
const target = (o: Partial<dataPlugins.DataCallTarget> = {}) => ({ tenantId: T, installId: INSTALL, sandboxKey: KEY, runnerId: 'data-runner-t1', ...o });

describe('AC7 / AC13 数据平面 → 运行器', () => {
  it('REQ-DP-010 按挂载的运行器选择、证书身份中的租户、令牌类型与无损的结构化文本', async () => {
    mode = 'ok';
    const c = clientFor([{ runnerId: 'data-runner-t1', tenantId: T, url: good.url }]);
    const r = await c.call(target(), 'count_by_ward', { ward: 'W1' }, {});
    // Raw text: the 18-digit number keeps every digit (the gateway parses it losslessly).
    expect(r.structuredContentText).toBe('{"id":110105199001011234,"x":1.10105199001011e17}');
    expect(seen.url).toBe(`/v1/sandboxes/${KEY}/call`);
    const claims = signer.verify(seen.auth!.replace(/^Bearer /, ''), { aud: INSTALL, typ: 'data-call' }) as unknown as Record<string, unknown>;
    expect(claims).toMatchObject({ typ: 'data-call', aud: INSTALL, tenantId: T, sandboxKey: KEY, iss: 'guling-data-plane' });
    // A runner pinned to another tenant, or an unknown runner id: never contacted.
    seen.url = undefined;
    await expect(c.call(target({ tenantId: U }), 'count_by_ward', {}, {})).rejects.toBeInstanceOf(DataInvokerError);
    await expect(c.call(target({ runnerId: 'data-runner-x' }), 'count_by_ward', {}, {})).rejects.toBeInstanceOf(DataInvokerError);
    expect(seen.url).toBeUndefined();
  });

  it('REQ-DP-010 运行器证书没有写明固定的租户即失败', async () => {
    mode = 'ok';
    const c = clientFor([{ runnerId: 'data-runner-t1', tenantId: T, url: wrong.url }]);
    await expect(c.call(target(), 'count_by_ward', {}, {})).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('REQ-DP-010 运行器的重定向从不跟随', async () => {
    mode = 'redirect';
    const c = clientFor([{ runnerId: 'data-runner-t1', tenantId: T, url: good.url }]);
    await expect(c.call(target(), 'count_by_ward', {}, {})).rejects.toMatchObject({ code: 'unavailable' });
    mode = 'ok';
  });
});
