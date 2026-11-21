// Spec 021 AC3: SM4-CTR + HMAC-SM3 (aead2) — an OpenSSL-composed cross vector and the tamper matrix: any change fails
// without returning plaintext.
import { describe, expect, it, vi } from 'vitest';
import * as prim from '../src/sm-primitives.ts';
import { AEAD2_OVERHEAD, aead2Open, aead2Seal } from '../src/aead2.ts';

const K = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
const NONCE = Buffer.from('000102030405060708090a0b', 'hex');
const AAD = Buffer.from('guling-aad');

describe('NFR-CMP-001 aead2 篡改矩阵与恒定时间比较', () => {
  it('matches a vector composed with the OpenSSL command line (HKDF-SM3 subkeys, SM4-CTR, HMAC-SM3 over the framed input)', () => {
    // encKey ‖ macKey from `openssl kdf … HKDF` (see sm-primitives.test.ts); ct = `openssl enc -sm4-ctr -K <encKey> -iv <nonce>00000001`;
    // tag = `openssl mac -digest SM3 -macopt hexkey:<macKey> HMAC` over "guling-sm4ctr-v1" ‖ u64(10) ‖ aad ‖ u64(31) ‖ nonce ‖ ct.
    const sealed = aead2Seal(K, AAD, Buffer.from('synthetic plaintext'), NONCE);
    expect(sealed.toString('hex')).toBe(`000102030405060708090a0bdbff228f0e61952d25c302005bd83c52b86169${'3d6816285a7e8ce4cf23a780fff57c273fbff00d69495b688e2ba6e49ea98580'}`);
    expect(aead2Open(K, AAD, sealed).toString()).toBe('synthetic plaintext');
    expect(sealed.length).toBe(19 + AEAD2_OVERHEAD);
  });

  it('random nonces; every single-byte change, truncation, extension, other aad or key fails before any decryption', () => {
    const pt = Buffer.from('合成数据：一段用于篡改测试的明文');
    const a = aead2Seal(K, AAD, pt);
    expect(aead2Seal(K, AAD, pt).equals(a)).toBe(false);
    const spy = vi.spyOn(prim, 'sm4Ctr');
    for (let i = 0; i < a.length; i++) {
      const b = Buffer.from(a);
      b[i]! ^= 0x01;
      expect(() => aead2Open(K, AAD, b), `byte ${i}`).toThrow(/authentication failed/);
    }
    expect(() => aead2Open(K, AAD, a.subarray(0, a.length - 1))).toThrow();
    expect(() => aead2Open(K, AAD, Buffer.concat([a, Buffer.from([0])]))).toThrow();
    expect(() => aead2Open(K, AAD, a.subarray(0, 43))).toThrow(/too short/);
    expect(() => aead2Open(K, Buffer.from('guling-aaD'), a)).toThrow(/authentication failed/);
    expect(() => aead2Open(K, Buffer.concat([AAD, Buffer.from([0])]), a)).toThrow(/authentication failed/);
    expect(() => aead2Open(Buffer.alloc(32, 9), AAD, a)).toThrow(/authentication failed/);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('security review M1: an empty, short or long key is refused (seal and open)', () => {
    const sealed = aead2Seal(K, AAD, Buffer.from('synthetic'));
    for (const key of [Buffer.alloc(0), Buffer.alloc(16), Buffer.alloc(31), Buffer.alloc(33)]) {
      expect(() => aead2Seal(key, AAD, Buffer.from('synthetic')), String(key.length)).toThrow(/32 bytes/);
      expect(() => aead2Open(key, AAD, sealed), String(key.length)).toThrow(/32 bytes/);
    }
  });

  it('the length prefixes separate aad and ciphertext (moving a byte across the boundary fails)', () => {
    const a = aead2Seal(K, Buffer.from('ab'), Buffer.from('cd'));
    expect(() => aead2Open(K, Buffer.from('a'), a)).toThrow();
  });
});
