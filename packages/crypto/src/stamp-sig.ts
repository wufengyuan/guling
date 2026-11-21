// Relay stamp signatures and digests (spec 021 table A A1 / A2; spec 039 design 6). The stamp's `v` is its algorithm
// identifier: v 1 = Ed25519 signature, SHA-256 body digest and key id (intl); v 2 = SM2 (GM/T 0009 default user id,
// r ‖ s), SM3 digest and key id (sm, enabled with step 4.3c part 2). The signer takes the version from the suite; a
// verifier dispatches only on the stamp's own `v`, which must be in its allowed set (Verifiers.stampVersions).
import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { sm3 } from './sm-primitives.ts';
import { Sm2PrivateKey, Sm2PublicKey, SM2_ID } from './sm2.ts';
import type { CryptoSuite } from './suite.ts';

export type StampVersion = 1 | 2;

export interface StampKeyPair {
  /** The stamp version this key signs (the suite's `stampVersion`). */
  readonly version: StampVersion;
  /** First 16 base64url characters of the version's hash of the SPKI PEM (registered with the host pin). */
  readonly keyId: string;
  readonly publicKeyPem: string;
  /** Signature over `data`: 64 bytes for both versions (Ed25519, or SM2 r ‖ s). The private half is never exported. */
  sign(data: Uint8Array): Buffer;
}

const digest = (version: StampVersion, data: Uint8Array | string): Buffer => (version === 2 ? sm3(data) : createHash('sha256').update(data).digest());

/** The request-body digest a stamp of `version` carries (`bd`, hex). */
export const stampBodyDigest = (version: StampVersion, body: Uint8Array): string => digest(version, body).toString('hex');

const keyIdOf = (version: StampVersion, publicKeyPem: string) => digest(version, publicKeyPem).toString('base64url').slice(0, 16);

/** A fresh key of the suite's stamp version (the host process generates one per start). */
export function newStampKeyPair(suite: Pick<CryptoSuite, 'stampVersion'>): StampKeyPair {
  if (suite.stampVersion === 2) {
    const k = Sm2PrivateKey.generate();
    const publicKeyPem = k.publicKey.pem();
    return { version: 2, keyId: keyIdOf(2, publicKeyPem), publicKeyPem, sign: (data) => k.sign(SM2_ID.stamp, data) };
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pk: KeyObject = privateKey;
  return { version: 1, keyId: keyIdOf(1, publicKeyPem), publicKeyPem, sign: (data) => sign(null, data, pk) };
}

/** Verifies a stamp signature by the stamp's own version; a key of another algorithm or any parse failure is false. */
export function verifyStampSignature(version: StampVersion, publicKeyPem: string, data: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (version === 2) return signature.length === 64 && Sm2PublicKey.fromPem(publicKeyPem).verify(SM2_ID.stamp, data, signature);
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, data, key, signature);
  } catch {
    return false;
  }
}
