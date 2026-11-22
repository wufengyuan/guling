// Spec 022 AC1 (security review H3): in-domain backend addresses and DNS pinning.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backendRequest, checkedAddresses, classifyAddress, inDomainAddress, parseInDomainHosts, readBody } from '../src/backend-address.ts';

const fake = async () => [{ address: '10.0.0.5', family: 4 }, { address: '203.0.113.9', family: 4 }];
const mixed = async () => [{ address: '127.0.0.1', family: 4 }, { address: '198.51.100.1', family: 4 }];
let server: Server;
let port = 0;
beforeAll(async () => {
  server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('REQ-MOD-001 域内后端地址（规格 022 AC1）', () => {
  it('REQ-MOD-001 域内后端地址：公网 IP 与链路本地拒绝启动、允许名单', async () => {
    expect(classifyAddress('127.0.0.1')).toBe('loopback');
    expect(classifyAddress('10.1.2.3')).toBe('private');
    expect(classifyAddress('172.31.0.1')).toBe('private');
    expect(classifyAddress('172.32.0.1')).toBe('public');
    expect(classifyAddress('192.168.65.254')).toBe('private');
    expect(classifyAddress('169.254.169.254')).toBe('link-local');
    expect(classifyAddress('fe80::1')).toBe('link-local');
    expect(classifyAddress('0.0.0.0')).toBe('unspecified');
    expect(classifyAddress('::')).toBe('unspecified');
    expect(classifyAddress('8.8.8.8')).toBe('public');
    expect(classifyAddress('::ffff:10.0.0.1')).toBe('private');
    expect(classifyAddress('::ffff:8.8.8.8')).toBe('public');
    expect(classifyAddress('fd00::5')).toBe('private');
    expect(inDomainAddress('100.64.1.1', false)).toBe(false);
    expect(inDomainAddress('100.64.1.1', true)).toBe(true);
    // Never, allow list or not.
    for (const ip of ['8.8.8.8', '169.254.169.254', '0.0.0.0']) expect(inDomainAddress(ip, true), ip).toBe(false);

    await expect(checkedAddresses('8.8.8.8', new Set())).rejects.toThrow(/public/);
    await expect(checkedAddresses('169.254.169.254', new Set())).rejects.toThrow(/link-local/);
    // One public address among private ones is enough to refuse.
    await expect(checkedAddresses('infer.hosp', new Set(['infer.hosp']), fake)).rejects.toThrow();
    expect(await checkedAddresses('infer.hosp', new Set(), async () => [{ address: '10.0.0.5', family: 4 }])).toHaveLength(1);
    expect(parseInDomainHosts('host.docker.internal, Infer.Hosp')).toEqual(new Set(['host.docker.internal', 'infer.hosp']));
    expect(() => parseInDomainHosts(Array.from({ length: 21 }, (_, i) => `h${i}`).join(','))).toThrow();
    expect(() => parseInDomainHosts('bad host')).toThrow();
  });

  it('REQ-MOD-001 域内后端地址：连接时重新解析且只用校验过的地址', async () => {
    let calls = 0;
    // First resolution in-domain, then rebound to a public address: the second connection is refused.
    const rebinding = async () => (++calls === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
    const url = `http://backend.test:${port}/v1`;
    const first = await backendRequest(url, { method: 'GET', headers: {}, signal: AbortSignal.timeout(5000), inDomain: { allow: new Set(), resolve: rebinding } });
    expect((await readBody(first, 100)).toString()).toBe('ok');
    await expect(backendRequest(url, { method: 'GET', headers: {}, signal: AbortSignal.timeout(5000), inDomain: { allow: new Set(), resolve: rebinding } })).rejects.toThrow(/not in the domain/);
    expect(calls).toBe(2);
    // A host resolving to several addresses, one of them outside: refused, never "try the next one".
    await expect(backendRequest(url, { method: 'GET', headers: {}, signal: AbortSignal.timeout(5000), inDomain: { allow: new Set(), resolve: mixed } })).rejects.toThrow();
    // A literal public IP is checked without any lookup.
    await expect(backendRequest('http://203.0.113.7:1/v1', { method: 'GET', headers: {}, signal: AbortSignal.timeout(5000), inDomain: { allow: new Set() } })).rejects.toThrow(/public/);
  });

  it('REQ-MOD-001 不跟随重定向：3xx 原样交给调用方', async () => {
    const redirect = createServer((_req, res) => res.writeHead(302, { location: 'http://203.0.113.7/' }).end());
    await new Promise<void>((r) => redirect.listen(0, '127.0.0.1', r));
    const res = await backendRequest(`http://127.0.0.1:${(redirect.address() as AddressInfo).port}/`, { method: 'GET', headers: {}, signal: AbortSignal.timeout(5000) });
    expect(res.statusCode).toBe(302);
    res.resume();
    await new Promise<void>((r) => redirect.close(() => r()));
  });
});
