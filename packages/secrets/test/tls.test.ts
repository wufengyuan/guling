// Spec 019 AC2 (NFR-SEC-002): the OpenBao CA is trusted only by the OpenBao client's own connections — never a global
// trust store; TLS 1.3 only; redirects and oversized responses are errors.
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BaoTransportError, httpsTransport, OpenBaoClient } from '../src/index.ts';
import { startFakeOpenBao, type FakeOpenBao } from './fake-openbao.ts';
import { testPki } from './test-pki.ts';

let bao: FakeOpenBao;
beforeAll(async () => {
  bao = await startFakeOpenBao();
});
afterAll(async () => {
  await bao.close();
});

describe('NFR-SEC-002 CA 只给 OpenBao 客户端（规格 019 AC2）', () => {
  it('the OpenBao client trusts the OpenBao CA on its own connection', async () => {
    const r = await httpsTransport(bao.url, bao.pki.ca.certPem).request('GET', 'sys/health', undefined);
    expect(r.status).toBe(200);
  });

  it('the global fetch (used for external hosts) does not trust the OpenBao CA', async () => {
    await expect(fetch(`${bao.url}/v1/sys/health`)).rejects.toThrow();
  });

  it('a certificate from another CA is refused (category tls)', async () => {
    await expect(httpsTransport(bao.url, testPki('stranger').ca.certPem).request('GET', 'sys/health', undefined)).rejects.toMatchObject({ category: 'tls' });
  });

  it('no source in packages/secrets/src touches NODE_EXTRA_CA_CERTS or a global agent', () => {
    const dir = join(import.meta.dirname, '../src');
    for (const f of readdirSync(dir)) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(text, f).not.toMatch(/NODE_EXTRA_CA_CERTS\s*[=:]|globalAgent|setDefaultCACertificates/);
    }
  });

  it('a TLS 1.2-only server is refused', async () => {
    const pki = testPki('tls12');
    const leaf = pki.leaf({ ips: ['127.0.0.1'] });
    const srv = https.createServer({ cert: leaf.certPem, key: leaf.keyPem, maxVersion: 'TLSv1.2' }, (_q, r) => r.end('{}'));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await expect(httpsTransport(`https://127.0.0.1:${(srv.address() as AddressInfo).port}`, pki.ca.certPem).request('GET', 'sys/health', undefined)).rejects.toMatchObject({ category: 'tls' });
    } finally {
      srv.close();
    }
  });

  it('a certificate for another address is refused', async () => {
    const pki = testPki('wrong-ip');
    const leaf = pki.leaf({ ips: ['10.9.9.9'] });
    const srv = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (_q, r) => r.end('{}'));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await expect(httpsTransport(`https://127.0.0.1:${(srv.address() as AddressInfo).port}`, pki.ca.certPem).request('GET', 'sys/health', undefined)).rejects.toBeInstanceOf(BaoTransportError);
    } finally {
      srv.close();
    }
  });

  it('3xx is an error, never followed', async () => {
    bao.state.redirect = true;
    try {
      await expect(httpsTransport(bao.url, bao.pki.ca.certPem).request('GET', 'sys/health', undefined)).rejects.toMatchObject({ category: 'redirect' });
    } finally {
      bao.state.redirect = false;
    }
  });

  it('responses over 64 KiB are refused', async () => {
    bao.state.kv.set('platform/server/big', { v: 'x'.repeat(70 * 1024) });
    const c = new OpenBaoClient({ transport: httpsTransport(bao.url, bao.pki.ca.certPem), roleId: bao.roleId, secretId: bao.secretId, maxStalenessMs: 60_000 });
    await c.start();
    try {
      await expect(c.read('platform', 'server/big', 'v')).rejects.toMatchObject({ category: 'unavailable' });
    } finally {
      c.stop();
    }
  });
});
