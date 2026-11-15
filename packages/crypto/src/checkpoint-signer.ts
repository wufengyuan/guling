// Audit checkpoint signing (spec 018 AC4, ADR-0023): a dedicated Ed25519 key, never a service-token key. The key
// identifier is the first 16 hex characters of SHA-256(SPKI DER); the fingerprint is the full digest. Step 4.3 adds an
// OpenBao Transit / SM2 implementation of the same `CheckpointSigner` shape.
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

export interface CheckpointSigner {
  readonly kid: string;
  readonly alg: 'Ed25519';
  sign(bytes: Buffer): Buffer;
}

export interface CheckpointKeys {
  verify(kid: string, bytes: Buffer, signature: Buffer): boolean;
  fingerprints(): { kid: string; fingerprint: string }[];
  has(kid: string): boolean;
  /** SPKI DER of a key (packages carry it; verifiers trust only registered fingerprints). */
  spki(kid: string): Buffer | undefined;
}

const spkiDer = (k: KeyObject) => k.export({ type: 'spki', format: 'der' });
export const keyFingerprint = (k: KeyObject) => createHash('sha256').update(spkiDer(k)).digest('hex');
export const keyId = (k: KeyObject) => keyFingerprint(k).slice(0, 16);

/** Splits a bundle of PEM blocks; anything outside BEGIN/END PUBLIC KEY blocks except whitespace is refused. */
function pemBlocks(text: string): string[] {
  const blocks = [...text.matchAll(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g)].map((m) => m[0]);
  const rest = text.replace(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g, '').trim();
  if (rest !== '') throw new Error('audit public key bundle contains something other than PUBLIC KEY blocks');
  return blocks;
}

/** Service-token public keys (server, data plane): the audit keys must differ from all of them. */
function forbiddenDers(forbidden: readonly string[]): Buffer[] {
  return forbidden.map((pem) => spkiDer(createPublicKey(pem)));
}

/**
 * Keys retired at a cutover (spec 019: the spec 018 file key, replaced by Transit): they verify only checkpoints whose
 * `cutoff` predates the cutover — a stolen old private key cannot sign new checkpoints that verify.
 */
export interface RetiredKeys {
  kids: ReadonlySet<string>;
  before: Date;
}

export class CheckpointKeyring implements CheckpointKeys {
  private readonly keys: Map<string, KeyObject>;
  private readonly retired: RetiredKeys | undefined;
  private constructor(keys: Map<string, KeyObject>, retired?: RetiredKeys) {
    this.keys = keys;
    this.retired = retired;
  }

  /** One or more SPKI PEM blocks. Refuses an empty bundle, non-Ed25519 keys, duplicate kids and forbidden keys. */
  static fromPemBundle(text: string, forbidden: readonly string[] = [], retired?: RetiredKeys): CheckpointKeyring {
    const blocks = pemBlocks(text);
    if (blocks.length === 0) throw new Error('audit public key bundle is empty');
    const banned = forbiddenDers(forbidden);
    const keys = new Map<string, KeyObject>();
    for (const pem of blocks) {
      const key = createPublicKey(pem);
      if (key.asymmetricKeyType !== 'ed25519') throw new Error('audit public keys must be Ed25519');
      const der = spkiDer(key);
      if (banned.some((b) => b.equals(der))) throw new Error('an audit public key equals a service-token public key');
      const kid = keyId(key);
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

  verify(kid: string, bytes: Buffer, signature: Buffer): boolean {
    const key = this.keys.get(kid);
    if (key === undefined || signature.length !== 64 || !this.allowedFor(kid, bytes)) return false;
    try {
      return verify(null, bytes, key, signature);
    } catch {
      return false;
    }
  }

  fingerprints(): { kid: string; fingerprint: string }[] {
    return [...this.keys.values()].map((k) => ({ kid: keyId(k), fingerprint: keyFingerprint(k) }));
  }

  spki(kid: string): Buffer | undefined {
    const key = this.keys.get(kid);
    return key === undefined ? undefined : spkiDer(key);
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
