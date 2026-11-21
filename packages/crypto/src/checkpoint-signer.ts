// Audit checkpoint signing (spec 018 AC4, ADR-0023; spec 021 AC7): a dedicated Ed25519 or SM2 key, never a service-token
// key of either algorithm. The key identifier is the first 16 hex characters of the fingerprint: SHA-256(SPKI DER) for
// Ed25519, SM3(SPKI DER) for SM2. A kid verifies only with its own key's algorithm (never retried with another).
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { Sm2PrivateKey, Sm2PublicKey, SM2_ID } from './sm2.ts';

export type CheckpointSigAlg = 'Ed25519' | 'SM2';

export interface CheckpointSigner {
  readonly kid: string;
  readonly alg: CheckpointSigAlg;
  sign(bytes: Buffer): Buffer;
}

export interface KeyFingerprint {
  kid: string;
  fingerprint: string;
  alg: CheckpointSigAlg;
  fingerprintAlg: 'sha256' | 'sm3';
}

export interface CheckpointKeys {
  verify(kid: string, bytes: Buffer, signature: Buffer): boolean;
  fingerprints(): KeyFingerprint[];
  has(kid: string): boolean;
  /** Algorithm of a registered key. */
  alg(kid: string): CheckpointSigAlg | undefined;
  /** SPKI DER of a key (packages carry it; verifiers trust only registered fingerprints). */
  spki(kid: string): Buffer | undefined;
}

const spkiDer = (k: KeyObject) => k.export({ type: 'spki', format: 'der' });
/** Ed25519 key: SHA-256(SPKI DER). */
export const keyFingerprint = (k: KeyObject) => createHash('sha256').update(spkiDer(k)).digest('hex');
export const keyId = (k: KeyObject) => keyFingerprint(k).slice(0, 16);

/** Ed25519 verification of a raw signature with a public KeyObject (Transit results are checked with it). */
export function ed25519Verify(key: KeyObject, bytes: Uint8Array, signature: Uint8Array): boolean {
  if (key.asymmetricKeyType !== 'ed25519' || signature.length !== 64) return false;
  try {
    return verify(null, bytes, key, signature);
  } catch {
    return false;
  }
}

type RingKey = { alg: 'Ed25519'; key: KeyObject; der: Buffer; fingerprint: string } | { alg: 'SM2'; key: Sm2PublicKey; der: Buffer; fingerprint: string };

/** An SPKI PEM block as Ed25519 or SM2 (strict); anything else throws. */
function ringKey(pem: string): RingKey {
  let ko: KeyObject | undefined;
  try {
    ko = createPublicKey(pem);
  } catch {
    ko = undefined;
  }
  if (ko?.asymmetricKeyType === 'ed25519') return { alg: 'Ed25519', key: ko, der: spkiDer(ko), fingerprint: keyFingerprint(ko) };
  let sm: Sm2PublicKey;
  try {
    sm = Sm2PublicKey.fromPem(pem);
  } catch {
    throw new Error('audit public keys must be Ed25519 or SM2');
  }
  return { alg: 'SM2', key: sm, der: sm.spki(), fingerprint: sm.fingerprint() };
}

/** Splits a bundle of PEM blocks; anything outside BEGIN/END PUBLIC KEY blocks except whitespace is refused. */
function pemBlocks(text: string): string[] {
  const blocks = [...text.matchAll(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g)].map((m) => m[0]);
  const rest = text.replace(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g, '').trim();
  if (rest !== '') throw new Error('audit public key bundle contains something other than PUBLIC KEY blocks');
  return blocks;
}

/** Service-token public keys (server, data plane; Ed25519 and SM2): the audit keys must differ from all of them. */
function forbiddenDers(forbidden: readonly string[]): Buffer[] {
  return forbidden.map((pem) => ringKey(pem).der);
}

/**
 * Keys retired at a cutover (spec 019: the spec 018 file key, replaced by Transit): they verify only checkpoints whose
 * `cutoff` predates the cutover — a stolen old private key cannot sign new checkpoints that verify.
 */
export interface RetiredKeys {
  kids: ReadonlySet<string>;
  before: Date;
}

const INTL_SIG_ALGS: ReadonlySet<CheckpointSigAlg> = new Set<CheckpointSigAlg>(['Ed25519']);

export class CheckpointKeyring implements CheckpointKeys {
  private readonly keys: Map<string, RingKey>;
  private readonly retired: RetiredKeys | undefined;
  private constructor(keys: Map<string, RingKey>, retired?: RetiredKeys) {
    this.keys = keys;
    this.retired = retired;
  }

  /**
   * One or more SPKI PEM blocks (Ed25519 and / or SM2). Refuses an empty bundle, other key types, key algorithms the
   * suite does not allow (`algs` = `verifiersFor(suite).checkpointSigAlgs`; default intl {Ed25519}: an SM2 key exists
   * only after a switch), duplicate kids (across algorithms) and keys equal to a forbidden (service-token) key.
   */
  static fromPemBundle(text: string, forbidden: readonly string[] = [], retired?: RetiredKeys, algs: ReadonlySet<CheckpointSigAlg> = INTL_SIG_ALGS): CheckpointKeyring {
    const blocks = pemBlocks(text);
    if (blocks.length === 0) throw new Error('audit public key bundle is empty');
    const banned = forbiddenDers(forbidden);
    const keys = new Map<string, RingKey>();
    for (const pem of blocks) {
      const key = ringKey(pem);
      if (!algs.has(key.alg)) throw new Error(`audit public key algorithm ${key.alg} is not allowed by the crypto suite`);
      if (banned.some((b) => b.equals(key.der))) throw new Error('an audit public key equals a service-token public key');
      const kid = key.fingerprint.slice(0, 16);
      if (keys.has(kid)) throw new Error(`duplicate audit key id ${kid}`);
      keys.set(kid, key);
    }
    if (retired !== undefined) for (const kid of retired.kids) if (!keys.has(kid)) throw new Error(`retired audit key ${kid} is not in the bundle`);
    return new CheckpointKeyring(keys, retired);
  }

  /** A retired kid verifies only a checkpoint body whose `cutoff` is before the cutover. */
  private allowedFor(kid: string, bytes: Buffer): boolean {
    if (this.retired === undefined || !this.retired.kids.has(kid)) return true;
    try {
      const cutoff = new Date(String((JSON.parse(bytes.toString('utf8')) as { cutoff?: unknown }).cutoff));
      return !Number.isNaN(cutoff.getTime()) && cutoff.getTime() < this.retired.before.getTime();
    } catch {
      return false;
    }
  }

  has(kid: string): boolean {
    return this.keys.has(kid);
  }

  alg(kid: string): CheckpointSigAlg | undefined {
    return this.keys.get(kid)?.alg;
  }

  verify(kid: string, bytes: Buffer, signature: Buffer): boolean {
    const k = this.keys.get(kid);
    if (k === undefined || signature.length !== 64 || !this.allowedFor(kid, bytes)) return false;
    try {
      return k.alg === 'Ed25519' ? verify(null, bytes, k.key, signature) : k.key.verify(SM2_ID.checkpoint, bytes, signature);
    } catch {
      return false;
    }
  }

  fingerprints(): KeyFingerprint[] {
    return [...this.keys.values()].map((k) => ({ kid: k.fingerprint.slice(0, 16), fingerprint: k.fingerprint, alg: k.alg, fingerprintAlg: k.alg === 'SM2' ? 'sm3' : 'sha256' }));
  }

  spki(kid: string): Buffer | undefined {
    return this.keys.get(kid)?.der;
  }
}

export class Ed25519CheckpointSigner implements CheckpointSigner {
  readonly kid: string;
  readonly alg = 'Ed25519' as const;
  private readonly key: KeyObject;
  private constructor(key: KeyObject, kid: string) {
    this.key = key;
    this.kid = kid;
  }

  /**
   * PKCS#8 PEM private key. Refused when it is not Ed25519, when its public key is not in the bundle, or when it equals
   * a service-token key (AC4).
   */
  static fromPem(privatePem: string, publicBundle: CheckpointKeyring, forbidden: readonly string[]): Ed25519CheckpointSigner {
    let key: KeyObject;
    try {
      key = createPrivateKey(privatePem);
    } catch {
      throw new Error('audit signing key is not a readable private key');
    }
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('audit signing key must be Ed25519');
    const pub = createPublicKey(key);
    const der = spkiDer(pub);
    if (forbiddenDers(forbidden).some((b) => b.equals(der))) throw new Error('the audit signing key equals a service-token key');
    const kid = keyId(pub);
    const paired = publicBundle.spki(kid);
    if (paired === undefined || !paired.equals(der)) throw new Error('the audit signing key does not pair with any key in the public bundle');
    return new Ed25519CheckpointSigner(key, kid);
  }

  sign(bytes: Buffer): Buffer {
    return sign(null, bytes, this.key);
  }
}

/**
 * SM2 checkpoint signer (spec 021 AC7): default user id, r ‖ s. The private key (PKCS#8 PEM, from
 * `platform/archiver/checkpoint-sm2/v<N>` or a hardware provider) must pair with a key of the public bundle and differ
 * from every service-token key; each signature is verified with the public key before it is returned.
 */
export class Sm2CheckpointSigner implements CheckpointSigner {
  readonly kid: string;
  readonly alg = 'SM2' as const;
  readonly #key: Sm2PrivateKey;
  private constructor(key: Sm2PrivateKey, kid: string) {
    this.#key = key;
    this.kid = kid;
  }

  static fromPem(privatePem: string, publicBundle: CheckpointKeys, forbidden: readonly string[]): Sm2CheckpointSigner {
    let key: Sm2PrivateKey;
    try {
      key = Sm2PrivateKey.fromPem(privatePem);
    } catch {
      throw new Error('audit signing key must be a readable SM2 private key');
    }
    const der = key.publicKey.spki();
    if (forbiddenDers(forbidden).some((b) => b.equals(der))) throw new Error('the audit signing key equals a service-token key');
    const kid = key.publicKey.fingerprint().slice(0, 16);
    const paired = publicBundle.spki(kid);
    if (paired === undefined || !paired.equals(der)) throw new Error('the audit signing key does not pair with any key in the public bundle');
    return new Sm2CheckpointSigner(key, kid);
  }

  sign(bytes: Buffer): Buffer {
    const sig = this.#key.sign(SM2_ID.checkpoint, bytes);
    if (!this.#key.publicKey.verify(SM2_ID.checkpoint, bytes, sig)) throw new Error('SM2 checkpoint signature does not verify');
    return sig;
  }
}
