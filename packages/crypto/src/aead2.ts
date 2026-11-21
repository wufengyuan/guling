// SM4-CTR + HMAC-SM3 encrypt-then-MAC (ADR-0026 "SM4-CTR + HMAC-SM3 规范"; ADR-0025 alg = 2):
//   encKey ‖ macKey = HKDF-SM3(IKM, 32 zero bytes, "guling-sm4ctr-hmacsm3-v1", 48)
//   nonce: 12 random bytes; counter block nonce ‖ 00000001
//   tag = HMAC-SM3(macKey, "guling-sm4ctr-v1" ‖ u64(len aad) ‖ aad ‖ u64(len(nonce ‖ ct)) ‖ nonce ‖ ct)
//   output nonce(12) ‖ ct ‖ tag(32); the tag is checked (timingSafeEqual) before any decryption.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { hkdfSm3, hmacSm3, sm4Ctr } from './sm-primitives.ts';

export const AEAD2_NONCE = 12;
export const AEAD2_TAG = 32;
export const AEAD2_OVERHEAD = AEAD2_NONCE + AEAD2_TAG;
const INFO = 'guling-sm4ctr-hmacsm3-v1';
const DOMAIN = Buffer.from('guling-sm4ctr-v1', 'latin1');
const ZERO_SALT = Buffer.alloc(32);
const MAX_BYTES = (2 ** 32 - 2) * 16;

export class Aead2Error extends Error {
  override name = 'Aead2Error';
}

/** The input key is exactly 32 bytes (security review M1: an empty or short key is refused, never stretched). */
function subkeys(ikm: Uint8Array): Buffer {
  if (ikm.length !== 32) throw new Aead2Error('aead2: key must be 32 bytes');
  return hkdfSm3(ikm, ZERO_SALT, INFO, 48);
}
const u64 = (n: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const counter = (nonce: Uint8Array): Buffer => Buffer.concat([nonce, Buffer.from([0, 0, 0, 1])]);
function tagOf(mac: Buffer, aad: Uint8Array, nonceCt: Uint8Array): Buffer {
  return hmacSm3(mac, Buffer.concat([DOMAIN, u64(aad.length), aad, u64(nonceCt.length), nonceCt]));
}

/** `nonce` only for frozen known-answer vectors; production callers never pass it. */
export function aead2Seal(ikm: Uint8Array, aad: Uint8Array, plaintext: Uint8Array, nonce: Uint8Array = randomBytes(AEAD2_NONCE)): Buffer {
  if (nonce.length !== AEAD2_NONCE) throw new Aead2Error('aead2: nonce must be 12 bytes');
  if (plaintext.length > MAX_BYTES) throw new Aead2Error('aead2: plaintext too long');
  const k = subkeys(ikm);
  try {
    const nonceCt = Buffer.concat([nonce, sm4Ctr(k.subarray(0, 16), counter(nonce), plaintext)]);
    return Buffer.concat([nonceCt, tagOf(k.subarray(16), aad, nonceCt)]);
  } finally {
    k.fill(0);
  }
}

export function aead2Open(ikm: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Buffer {
  if (sealed.length < AEAD2_OVERHEAD) throw new Aead2Error('aead2: too short');
  const k = subkeys(ikm);
  try {
    const nonceCt = sealed.subarray(0, sealed.length - AEAD2_TAG);
    const tag = sealed.subarray(sealed.length - AEAD2_TAG);
    if (!timingSafeEqual(tagOf(k.subarray(16), aad, nonceCt), tag)) throw new Aead2Error('aead2: authentication failed');
    return sm4Ctr(k.subarray(0, 16), counter(nonceCt.subarray(0, AEAD2_NONCE)), nonceCt.subarray(AEAD2_NONCE));
  } finally {
    k.fill(0); // zeroise the HKDF subkeys (security review L)
  }
}
