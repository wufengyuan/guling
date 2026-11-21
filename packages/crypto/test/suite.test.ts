// Spec 021 AC1: GULING_CRYPTO values, the capability table of both suites, and the self-test refusing on any tampered vector.
import { describe, expect, it } from 'vitest';
import { acceptsCredential, credentialHash, INTL, SM, SM_NOT_ENABLED_MESSAGE, SM_SUITE_ENABLED, runSelfTest, SELFTEST_VECTORS, suiteFromEnv, CryptoSuiteError } from '../src/index.ts';
import { sm3Hex } from '../src/sm-primitives.ts';
import { createHash } from 'node:crypto';

describe('NFR-CMP-001 GULING_CRYPTO 取值、能力表、自检篡改即拒绝', () => {
  it('intl by default, sm when asked, anything else refuses', () => {
    expect(suiteFromEnv({})).toBe(INTL);
    expect(suiteFromEnv({ GULING_CRYPTO: 'intl' })).toBe(INTL);
    // Step 4.3c part 1: sm is refused at start-up (fail closed) until part 2 enables it; the suite itself stays testable.
    expect(() => suiteFromEnv({ GULING_CRYPTO: 'sm' })).toThrow(expect.objectContaining({ code: 'crypto.sm-not-enabled', message: SM_NOT_ENABLED_MESSAGE }));
    expect(SM_SUITE_ENABLED).toBe(false);
    expect(suiteFromEnv({ GULING_CRYPTO: 'sm' }, true)).toBe(SM);
    for (const bad of ['SM', 'gm', '', 'sm ', 'aes']) expect(() => suiteFromEnv({ GULING_CRYPTO: bad })).toThrow(CryptoSuiteError);
  });

  it('capabilities: intl keeps every 4.3b format; sm switches each one', () => {
    expect([INTL.checkpoint, INTL.columnAlg, INTL.handleScheme, INTL.serviceTokenAlg, INTL.modelToken.prefix, INTL.packageFormat, INTL.stateCookie]).toEqual([
      { version: 2, sigAlg: 'Ed25519', hashAlg: 'sha256' }, 1, 1, 'EdDSA', 'glm3_', 'guling-forensic-package-v1', 'v1.',
    ]);
    expect([SM.checkpoint, SM.columnAlg, SM.handleScheme, SM.serviceTokenAlg, SM.modelToken.prefix, SM.packageFormat, SM.stateCookie]).toEqual([
      { version: 3, sigAlg: 'SM2', hashAlg: 'sm3' }, 2, 2, 'SM2SM3', 'glm4_', 'guling-forensic-package-v2', 'v2.',
    ]);
    expect(INTL.hash.hex('abc')).toBe(createHash('sha256').update('abc').digest('hex'));
    expect(SM.hash.hex('abc')).toBe(sm3Hex('abc'));
    for (const s of [INTL, SM]) {
      const k = Buffer.alloc(32, 7);
      expect(s.aead.open(k, Buffer.from('a'), s.aead.seal(k, Buffer.from('a'), Buffer.from('x'))).toString()).toBe('x');
      expect(() => s.aead.open(k, Buffer.from('b'), s.aead.seal(k, Buffer.from('a'), Buffer.from('x')))).toThrow();
    }
  });

  it('NFR-CMP-001 原语清单：Web 会话与内核凭据存储哈希 — chosen by the prefix; intl accepts only gws_ / gls_, sm both (old ones: database window)', () => {
    expect(credentialHash('gws_abc')).toBe(createHash('sha256').update('gws_abc').digest('hex'));
    expect(credentialHash('gws2_abc')).toBe(sm3Hex('gws2_abc'));
    expect(credentialHash('gls2_abc')).toBe(sm3Hex('gls2_abc'));
    expect([acceptsCredential(INTL, 'gws_x', 'webSession'), acceptsCredential(INTL, 'gws2_x', 'webSession')]).toEqual([true, false]);
    expect([acceptsCredential(SM, 'gls_x', 'kernel'), acceptsCredential(SM, 'gls2_x', 'kernel'), acceptsCredential(SM, 'glsx_x', 'kernel')]).toEqual([true, true, false]);
  });

  it('the self-test passes for sm (≤ 50 ms after warm-up) and refuses when any vector is tampered with', () => {
    runSelfTest(SM);
    // Best of five (the full unit run shares the CPU with other test files).
    const times = Array.from({ length: 5 }, () => {
      const t0 = performance.now();
      runSelfTest(SM);
      return performance.now() - t0;
    });
    expect(Math.min(...times)).toBeLessThan(50);
    for (const key of Object.keys(SELFTEST_VECTORS) as (keyof typeof SELFTEST_VECTORS)[]) {
      const v = { ...SELFTEST_VECTORS, [key]: SELFTEST_VECTORS[key].replace(/^./, (c) => (c === '0' ? '1' : '0')) };
      expect(() => runSelfTest(SM, v), key).toThrow(/crypto self-test failed/);
    }
    runSelfTest(INTL);
  });
});
