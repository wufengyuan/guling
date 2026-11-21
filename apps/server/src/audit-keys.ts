// Audit checkpoint keys from OpenBao (spec 019 AC7): Transit `guling-audit-checkpoint` (Ed25519, not exportable) signs;
// the public key set is every Transit version plus the historical bundle `platform/archiver/legacy-audit-keys` (the
// spec 018 file key's public key, kept forever so old checkpoints stay verifiable).
import { createPublicKey, type KeyObject } from 'node:crypto';
import { AUDIT_CHECKPOINT_KEY, type CheckpointSignerPort, type SecretSource, type TransitKeys, type TransitSigner } from '@guling/core';
import { ed25519Verify, keyFingerprint, keyId, type RetiredKeys } from '@guling/crypto';
import { ed25519FromRaw } from '@guling/secrets';

/** The bootstrap writes this marker when a deployment never had a file-signed checkpoint (fresh volumes). */
export const NO_LEGACY_KEYS = 'none';

const pem = (k: KeyObject) => k.export({ type: 'spki', format: 'pem' }).toString();

export interface AuditKeySet {
  /** PEM bundle: Transit versions (oldest first) + legacy keys. */
  bundle: string;
  /** The legacy (spec 018 file) keys, valid only for checkpoints whose cutoff predates the cutover. */
  retired: RetiredKeys | undefined;
}

/**
 * Transit versions + the legacy keys pinned at the cutover (`platform/archiver/legacy-audit-keys`: `publicKeysPem`,
 * `fingerprints`, `cutoverAt`; written once by the bootstrap with the root token — the ops policy cannot write it).
 * Fails closed: missing fields, or legacy keys that differ from the pinned fingerprints (a later addition), refuse.
 */
export async function auditPublicKeys(secrets: SecretSource & TransitKeys): Promise<AuditKeySet> {
  const transit = await secrets.publicKeys(AUDIT_CHECKPOINT_KEY);
  const legacy = (await secrets.read('platform', 'archiver/legacy-audit-keys', 'publicKeysPem')).trim();
  const pinned = (await secrets.read('platform', 'archiver/legacy-audit-keys', 'fingerprints')).trim();
  const cutoverAt = new Date(await secrets.read('platform', 'archiver/legacy-audit-keys', 'cutoverAt'));
  if (Number.isNaN(cutoverAt.getTime())) throw new Error('legacy audit keys: cutoverAt is not a date');
  const parts = [...transit.entries()].toSorted(([a], [b]) => a - b).map(([, raw]) => pem(ed25519FromRaw(raw)));
  if (legacy === NO_LEGACY_KEYS) {
    if (pinned !== NO_LEGACY_KEYS) throw new Error('legacy audit keys: pinned fingerprints without keys');
    return { bundle: parts.join(''), retired: undefined };
  }
  const blocks = legacy.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? [];
  const keys = blocks.map((b) => createPublicKey(b));
  const actual = keys.map((k) => keyFingerprint(k)).toSorted().join(',');
  if (actual !== pinned.split(',').map((f) => f.trim()).toSorted().join(',')) throw new Error('legacy audit keys differ from the fingerprints pinned at the cutover');
  return { bundle: parts.join('') + `${legacy}\n`, retired: { kids: new Set(keys.map((k) => keyId(k))), before: cutoverAt } };
}

/**
 * Spec 021 AC7 (sm suite, software provider): `platform/archiver/checkpoint-sm2/state` (`current`, `publicKeysPem` — every
 * version's SPKI, kept forever so old checkpoints verify) and `platform/archiver/checkpoint-sm2/v<current>`
 * (`privateKeyPem`). Each version path is written once; anything missing or malformed rejects (fail closed).
 */
export async function sm2CheckpointMaterial(secrets: SecretSource): Promise<{ version: number; privatePem: string; publicKeysPem: string }> {
  const current = (await secrets.read('platform', 'archiver/checkpoint-sm2/state', 'current')).trim();
  if (!/^[1-9][0-9]{0,8}$/.test(current)) throw new Error('checkpoint-sm2 state: current is not a version number');
  const publicKeysPem = (await secrets.read('platform', 'archiver/checkpoint-sm2/state', 'publicKeysPem')).trim();
  const privatePem = await secrets.read('platform', `archiver/checkpoint-sm2/v${current}`, 'privateKeyPem');
  return { version: Number(current), privatePem, publicKeysPem: `${publicKeysPem}\n` };
}

/** Spec 021: the server's copy of the SM2 checkpoint public keys (`platform/server/audit-public-sm2`). */
export async function sm2AuditPublicKeys(secrets: SecretSource): Promise<string> {
  return `${(await secrets.read('platform', 'server/audit-public-sm2', 'publicKeysPem')).trim()}\n`;
}

/** Back-compat: the bundle only. */
export async function auditPublicKeyBundle(secrets: SecretSource & TransitKeys): Promise<string> {
  return (await auditPublicKeys(secrets)).bundle;
}

/**
 * Checkpoint signer over Transit. `prepare` pins the latest version (its kid goes into the body); `sign` asks Transit to
 * sign with exactly that version and verifies the result with its public key before returning it. The key must be in
 * the keyring checked at startup (never a service-token key): a version added later needs an archiver restart
 * (`pnpm secrets:rotate audit-checkpoint` restarts it), until then checkpoints fail closed.
 */
export class TransitCheckpointSigner implements CheckpointSignerPort {
  readonly alg = 'Ed25519' as const;
  kid = '';
  private version = 0;
  private key: KeyObject | undefined;
  private readonly transit: TransitSigner & TransitKeys;
  private readonly allowed: (kid: string) => boolean;
  constructor(transit: TransitSigner & TransitKeys, allowed: (kid: string) => boolean) {
    this.transit = transit;
    this.allowed = allowed;
  }

  async prepare(): Promise<void> {
    const keys = await this.transit.publicKeys(AUDIT_CHECKPOINT_KEY);
    const version = Math.max(...keys.keys());
    const key = ed25519FromRaw(keys.get(version)!);
    const kid = keyId(key);
    if (!this.allowed(kid)) throw new Error('audit checkpoint key version is not in the startup keyring (restart the archiver after a rotation)');
    this.version = version;
    this.key = key;
    this.kid = kid;
  }

  async sign(bytes: Buffer): Promise<Buffer> {
    if (this.key === undefined) await this.prepare();
    const s = await this.transit.sign(AUDIT_CHECKPOINT_KEY, bytes, this.version);
    const sig = Buffer.from(s.signature);
    if (s.version !== this.version || !ed25519Verify(this.key!, bytes, sig)) throw new Error('Transit checkpoint signature does not verify');
    return sig;
  }
}
