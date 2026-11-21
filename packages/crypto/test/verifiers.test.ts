// Spec 021 AC5: the stored identifier selects the algorithm, within the verifier's allowed set; never a retry.
import { describe, expect, it } from 'vitest';
import { AlgorithmRefused, hashByName, INTL, SM, verifiersFor } from '../src/index.ts';

describe('NFR-SEC-003 标识篡改即拒绝、不改用另一算法', () => {
  it('intl allows sha256 only; sm allows sha256 (stored before the switch) and sm3', () => {
    expect([...verifiersFor(INTL).auditAlgs]).toEqual(['sha256']);
    expect([...verifiersFor(SM).auditAlgs].toSorted()).toEqual(['sha256', 'sm3']);
    expect([...verifiersFor(INTL).checkpointVersions]).toEqual([1, 2]);
    expect([...verifiersFor(SM).checkpointVersions]).toEqual([1, 2, 3]);
    expect([...verifiersFor(INTL).checkpointSigAlgs]).toEqual(['Ed25519']);
    expect([...verifiersFor(SM).checkpointSigAlgs]).toEqual(['Ed25519', 'SM2']);
    expect([...verifiersFor(INTL).handleSchemes]).toEqual([1]);
    expect([...verifiersFor(SM).handleSchemes]).toEqual([1, 2]);
  });

  it('missing, unknown, differently cased or disallowed identifiers refuse', () => {
    for (const alg of [undefined, null, '', 'SHA256', 'sha-256', 'SM3', 'md5', 'sha512', 1]) {
      expect(() => verifiersFor(SM).hash(alg), String(alg)).toThrow(AlgorithmRefused);
    }
    expect(() => verifiersFor(INTL).hash('sm3')).toThrow(AlgorithmRefused);
    expect(verifiersFor(SM).hash('sm3').name).toBe('sm3');
    expect(verifiersFor(SM).hash('sha256').name).toBe('sha256');
  });

  it('the identifier alone selects: a value hashed with one algorithm never matches under the other', () => {
    const v = verifiersFor(SM);
    const stored = v.hash('sm3').hex('synthetic row');
    // tampering the identifier to sha256 selects SHA-256 (one computation) and fails; no fallback to SM3
    expect(v.hash('sha256').hex('synthetic row')).not.toBe(stored);
    expect(hashByName('sm3')!.hex('abc')).toBe('66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0');
    expect(hashByName('sha3')).toBeUndefined();
  });
});
