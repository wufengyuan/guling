// SM2 signatures on the GB/T 32918.5 recommended curve (spec 021 AC2, ADR-0026). Storage and transport format: r ‖ s,
// 64 bytes big-endian. DER only for OpenSSL interoperability. User id: GM/T 0009 default for every purpose, fixed by the
// verifier (never taken from input). Keys: SPKI (id-ecPublicKey + 1.2.156.10197.1.301) and PKCS#8.
import { createECDH, type KeyObject } from 'node:crypto';
import {
  digestE,
  pkcs8Of,
  pointFromSpki,
  pointFromUncompressed,
  randomScalar,
  scalarFromPkcs8,
  sigFromDerStrict,
  sigToDer,
  sign,
  SM2P256,
  Sm2KeyError,
  spkiOf,
  toBig,
  be32,
  uncompressed,
  validScalar,
  verifyRaw,
  type Point,
} from './sm2-internal.ts';
import { sm3Hex } from './sm-primitives.ts';

export { Sm2KeyError } from './sm2-internal.ts';

const DEFAULT_ID = Buffer.from('1234567812345678', 'latin1');
/** Per-purpose user ids (all the GM/T 0009 default, so third parties verify with default parameters). */
export const SM2_ID = { serviceToken: DEFAULT_ID, modelToken: DEFAULT_ID, checkpoint: DEFAULT_ID, stamp: DEFAULT_ID } as const;

// Module load: the recommended base point equals OpenSSL's (createECDH('SM2') with private key 1).
{
  const e = createECDH('SM2');
  e.setPrivateKey(be32(1n));
  if (!e.getPublicKey().equals(uncompressed(SM2P256.Point.BASE))) throw new Error('sm2: base point differs from OpenSSL SM2');
}

function pemBody(pem: string, label: string): Buffer {
  const m = new RegExp(`^-----BEGIN ${label}-----\\r?\\n([A-Za-z0-9+/=\\r\\n]+)-----END ${label}-----\\r?\\n?$`).exec(pem.trim() + '\n');
  if (m === null) throw new Sm2KeyError(`sm2: ${label} PEM expected`);
  const b64 = m[1]!.replace(/\s+/g, '');
  const der = Buffer.from(b64, 'base64');
  // Canonical base64 only (security review): decoding then re-encoding must give the same text.
  if (der.toString('base64') !== b64) throw new Sm2KeyError(`sm2: ${label} PEM is not canonical base64`);
  return der;
}
function keyDer(k: KeyObject, kind: 'public' | 'private'): Buffer {
  if (k.type !== kind || (k.asymmetricKeyType !== undefined && (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'SM2'))) throw new Sm2KeyError(`sm2: not an SM2 ${kind} key`);
  return kind === 'public' ? k.export({ type: 'spki', format: 'der' }) : k.export({ type: 'pkcs8', format: 'der' });
}

export class Sm2PublicKey {
  readonly point: Point;
  private constructor(point: Point) {
    this.point = point;
    point.precompute(8);
  }
  static fromSpki(spki: Uint8Array): Sm2PublicKey {
    return new Sm2PublicKey(pointFromSpki(SM2P256, spki));
  }
  static fromUncompressed(raw: Uint8Array): Sm2PublicKey {
    return new Sm2PublicKey(pointFromUncompressed(SM2P256, raw));
  }
  static fromPem(pem: string | KeyObject): Sm2PublicKey {
    return Sm2PublicKey.fromSpki(typeof pem === 'string' ? pemBody(pem, 'PUBLIC KEY') : keyDer(pem, 'public'));
  }
  spki(): Buffer {
    return spkiOf(this.point);
  }
  pem(): string {
    return `-----BEGIN PUBLIC KEY-----\n${this.spki().toString('base64').replace(/(.{64})/g, '$1\n').trim()}\n-----END PUBLIC KEY-----\n`;
  }
  /** SM3(SPKI DER), hex: the SM2 fingerprint; kid = first 16 hex characters. */
  fingerprint(): string {
    return sm3Hex(this.spki());
  }
  /** e = SM3(Z_A ‖ M). */
  e(id: Uint8Array, msg: Uint8Array): bigint {
    return digestE(SM2P256, id, this.point, msg);
  }
  verify(id: Uint8Array, msg: Uint8Array, signature: Uint8Array): boolean {
    if (signature.length !== 64) return false;
    return verifyRaw(SM2P256, this.point, this.e(id, msg), toBig(signature.subarray(0, 32)), toBig(signature.subarray(32)));
  }
  /** Interoperability: a strict DER signature. */
  verifyDer(id: Uint8Array, msg: Uint8Array, derSig: Uint8Array): boolean {
    let rs: { r: bigint; s: bigint };
    try {
      rs = sigFromDerStrict(derSig);
    } catch {
      return false;
    }
    return verifyRaw(SM2P256, this.point, this.e(id, msg), rs.r, rs.s);
  }
}

export class Sm2PrivateKey {
  readonly #d: bigint;
  readonly publicKey: Sm2PublicKey;
  private constructor(d: bigint) {
    if (!validScalar(SM2P256, d)) throw new Sm2KeyError('sm2: private key outside [1, n − 2]');
    this.#d = d;
    this.publicKey = Sm2PublicKey.fromUncompressed(uncompressed(SM2P256.Point.BASE.multiply(d)));
  }
  static generate(): Sm2PrivateKey {
    return new Sm2PrivateKey(randomScalar(SM2P256));
  }
  /**
   * PKCS#8 (Node / OpenSSL generated or ours): SM2 OIDs required; the scalar must be in [1, n − 2]; the embedded public
   * key, when present, must match. Node re-imports an SM2 PEM without a key type (OpenSSL 3's "SM2" key), so the DER is
   * parsed here.
   */
  static fromPem(pem: string | KeyObject): Sm2PrivateKey {
    const der = typeof pem === 'string' ? pemBody(pem, 'PRIVATE KEY') : keyDer(pem, 'private');
    const { d, publicKey } = scalarFromPkcs8(der);
    const key = new Sm2PrivateKey(d);
    if (publicKey !== undefined && !Sm2PublicKey.fromUncompressed(publicKey).point.equals(key.publicKey.point)) throw new Sm2KeyError('sm2: key pair mismatch');
    return key;
  }
  pem(): string {
    return `-----BEGIN PRIVATE KEY-----\n${pkcs8Of(this.#d, this.publicKey.point).toString('base64').replace(/(.{64})/g, '$1\n').trim()}\n-----END PRIVATE KEY-----\n`;
  }
  /** r ‖ s (64 bytes); hedged k. */
  sign(id: Uint8Array, msg: Uint8Array): Buffer {
    const { r, s } = sign(SM2P256, this.#d, this.publicKey.e(id, msg));
    return Buffer.concat([be32(r), be32(s)]);
  }
}

export const sm2SignatureToDer = (sig: Uint8Array): Buffer => {
  if (sig.length !== 64) throw new Sm2KeyError('sm2: signature must be 64 bytes');
  return sigToDer(toBig(sig.subarray(0, 32)), toBig(sig.subarray(32)));
};
export const sm2SignatureFromDer = (derSig: Uint8Array): Buffer => {
  const { r, s } = sigFromDerStrict(derSig);
  if (r < 1n || s < 1n || r >= SM2P256.n || s >= SM2P256.n) throw new Sm2KeyError('sm2: signature component out of range');
  return Buffer.concat([be32(r), be32(s)]);
};
