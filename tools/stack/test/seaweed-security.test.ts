// Spec 019 AC12: certificates (OpenBao server, SeaweedFS gRPC) are re-issued when less than 30 days remain.
import { describe, expect, it } from 'vitest';
import { testPki } from '../../../packages/secrets/test/test-pki.ts';
import { certExpiresSoon } from '../src/openbao.ts';

describe('REQ-AUD-003 SeaweedFS / OpenBao 证书续期阈值（规格 019 AC12）', () => {
  const pem = testPki('renew').leaf({ dns: ['seaweedfs.internal'], cn: 'seaweedfs.internal' }).certPem; // valid ~1 day
  it('renews a missing or unparsable certificate', () => {
    expect(certExpiresSoon(undefined)).toBe(true);
    expect(certExpiresSoon('not a certificate')).toBe(true);
  });
  it('renews under 30 days remaining, keeps it otherwise', () => {
    expect(certExpiresSoon(pem, Date.now())).toBe(true);
    expect(certExpiresSoon(pem, Date.now() - 31 * 86_400_000)).toBe(false);
    expect(certExpiresSoon(pem, Date.now() - 29 * 86_400_000)).toBe(true);
  });
});
