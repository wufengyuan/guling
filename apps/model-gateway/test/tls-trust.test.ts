// Spec 019 AC2 (NFR-SEC-002): the OpenBao CA is never a global trust anchor. The gateway's backend calls (global fetch)
// refuse a certificate the local CA issued for an external host name.
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { testPki } from '../../../packages/secrets/test/test-pki.ts';

describe('NFR-SEC-002 网关拒绝本地 CA 为外部主机签发的证书', () => {
  it('fetch to a server presenting a local-CA certificate for api.deepseek.com fails', async () => {
    expect(process.env.NODE_EXTRA_CA_CERTS).toBeUndefined();
    const pki = testPki('local-openbao-ca');
    const leaf = pki.leaf({ dns: ['api.deepseek.com', 'localhost'], ips: ['127.0.0.1'] });
    const srv = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (_q, r) => r.end('{}'));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      await expect(fetch(`https://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/chat/completions`, { method: 'POST', body: '{}', redirect: 'error' })).rejects.toThrow();
    } finally {
      srv.close();
    }
  });

  it('the compose file never sets NODE_EXTRA_CA_CERTS', async () => {
    const { readFileSync } = await import('node:fs');
    const compose = readFileSync(new URL('../../../deploy/compose/docker-compose.yml', import.meta.url), 'utf8');
    expect(compose).not.toContain('NODE_EXTRA_CA_CERTS');
  });
});
