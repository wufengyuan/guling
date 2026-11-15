// Spec 019 AC7 (NFR-SEC-005): checkpoints signed by Transit `guling-audit-checkpoint`. The kid format is unchanged, the
// result is verified before use, the historical (spec 018 file key) public keys still verify old checkpoints, and the
// audit key may never equal a service-token key (peer-public-keys).
import { generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { SecretSource, TransitKeys, TransitSigner } from '@guling/core';
import { CheckpointKeyring, Ed25519CheckpointSigner, keyId } from '@guling/crypto';
import { validateArchiverConfig } from '../src/archive/config.ts';
import { auditPublicKeys, NO_LEGACY_KEYS, TransitCheckpointSigner } from '../src/audit-keys.ts';
import { keyFingerprint } from '@guling/crypto';

const raw = (k: KeyObject) => (k.export({ type: 'spki', format: 'der' }) as Buffer).subarray(12);
const pem = (k: KeyObject) => k.export({ type: 'spki', format: 'pem' }).toString();

function fakeTransit(opts: { lie?: boolean } = {}) {
  const versions = new Map([[1, generateKeyPairSync('ed25519')]]);
  const kv = new Map<string, Record<string, string>>([['archiver/legacy-audit-keys', { publicKeysPem: NO_LEGACY_KEYS, fingerprints: NO_LEGACY_KEYS, cutoverAt: '2026-11-15T00:00:00.000Z' }]]);
  const t: SecretSource & TransitKeys & TransitSigner & { rotate(): void; kv: Map<string, Record<string, string>>; versions: typeof versions } = {
    kv,
    versions,
    rotate: () => void versions.set(versions.size + 1, generateKeyPairSync('ed25519')),
    read: async (_m, path, field) => kv.get(path)?.[field] ?? Promise.reject(new Error('missing')),
    publicKeys: async () => new Map([...versions].map(([v, k]) => [v, raw(k.publicKey)])),
    createTenantKey: async () => undefined,
    createHandlesKey: async () => undefined,
    sign: async (_key, data, version) => {
      const v = version ?? Math.max(...versions.keys());
      const signature = sign(null, data, versions.get(v)!.privateKey);
      if (opts.lie) signature[0]! ^= 1;
      return { version: v, signature };
    },
  };
  return t;
}
const server = generateKeyPairSync('ed25519');
const dataPlane = generateKeyPairSync('ed25519');

async function configured(t: ReturnType<typeof fakeTransit>, peers = { server: pem(server.publicKey), dataPlane: pem(dataPlane.publicKey) }) {
  const keys = await auditPublicKeys(t);
  return validateArchiverConfig(
    { DATABASE_URL: 'postgres://guling_archiver@172.30.10.70:5432/guling', ARCHIVE_S3_ACCESS_KEY: 'guling-archiver', ARCHIVE_S3_ENDPOINT: 'https://s3.example', NODE_ENV: 'test' },
    { auditPublicKeys: keys.bundle, ...(keys.retired ? { retired: keys.retired } : {}), serverPublicKey: peers.server, dataPlanePublicKey: peers.dataPlane, s3SecretKey: 'synthetic', signer: (ring) => new TransitCheckpointSigner(t, (kid) => ring.has(kid)) },
  );
}

describe('NFR-SEC-005 Transit 检查点签名（规格 019 AC7）', () => {
  it('kid = first 16 hex of SHA-256(SPKI DER) of the Transit version; the signature verifies with the keyring', async () => {
    const t = fakeTransit();
    const r = await configured(t);
    if (!r.ok) throw new Error(r.error);
    await r.config.signer.prepare!();
    expect(r.config.signer.kid).toBe(keyId(t.versions.get(1)!.publicKey));
    const body = Buffer.from('{"v":1,"kind":"guling-audit-checkpoint"}');
    const sig = await r.config.signer.sign(body);
    expect(r.config.keyring.verify(r.config.signer.kid, body, sig)).toBe(true);
    expect([...r.config.publicKeysPem.keys()]).toEqual([r.config.signer.kid]);
  });

  it('a Transit answer that does not verify is refused before use', async () => {
    const t = fakeTransit({ lie: true });
    const r = await configured(t);
    if (!r.ok) throw new Error(r.error);
    await expect(Promise.resolve(r.config.signer.sign(Buffer.from('x')))).rejects.toThrow(/does not verify/);
  });

  it('historical public keys (spec 018 file key) verify only checkpoints whose cutoff predates the pinned cutover (review L1)', async () => {
    const t = fakeTransit();
    const old = generateKeyPairSync('ed25519');
    t.kv.set('archiver/legacy-audit-keys', { publicKeysPem: pem(old.publicKey), fingerprints: keyFingerprint(old.publicKey), cutoverAt: '2026-11-15T00:00:00.000Z' });
    const r = await configured(t);
    if (!r.ok) throw new Error(r.error);
    const oldRing = CheckpointKeyring.fromPemBundle(pem(old.publicKey));
    const oldSigner = Ed25519CheckpointSigner.fromPem(old.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), oldRing, []);
    const before = Buffer.from(JSON.stringify({ v: 1, cutoff: '2026-11-14T23:00:00.000Z' }));
    const after = Buffer.from(JSON.stringify({ v: 1, cutoff: '2026-11-15T01:00:00.000Z' }));
    expect(r.config.keyring.verify(oldSigner.kid, before, oldSigner.sign(before))).toBe(true);
    // A stolen old private key cannot produce a new checkpoint that verifies.
    expect(r.config.keyring.verify(oldSigner.kid, after, oldSigner.sign(after))).toBe(false);
    expect(r.config.keyring.verify(oldSigner.kid, Buffer.from('not json'), oldSigner.sign(Buffer.from('not json')))).toBe(false);
    expect(r.config.keyring.fingerprints()).toHaveLength(2);
  });

  it('legacy keys added after the cutover (fingerprints not pinned) or a missing cutover refuse to start', async () => {
    const t = fakeTransit();
    const old = generateKeyPairSync('ed25519');
    const added = generateKeyPairSync('ed25519');
    t.kv.set('archiver/legacy-audit-keys', { publicKeysPem: `${pem(old.publicKey)}${pem(added.publicKey)}`, fingerprints: keyFingerprint(old.publicKey), cutoverAt: '2026-11-15T00:00:00.000Z' });
    await expect(auditPublicKeys(t)).rejects.toThrow(/pinned/);
    t.kv.set('archiver/legacy-audit-keys', { publicKeysPem: pem(old.publicKey), fingerprints: keyFingerprint(old.publicKey) });
    await expect(auditPublicKeys(t)).rejects.toThrow();
    t.kv.set('archiver/legacy-audit-keys', { publicKeysPem: NO_LEGACY_KEYS, fingerprints: keyFingerprint(old.publicKey), cutoverAt: '2026-11-15T00:00:00.000Z' });
    await expect(auditPublicKeys(t)).rejects.toThrow(/pinned/);
  });

  it('the audit key may not equal a service-token public key (taken from peer-public-keys)', async () => {
    const t = fakeTransit();
    const r = await configured(t, { server: pem(t.versions.get(1)!.publicKey), dataPlane: pem(dataPlane.publicKey) });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('service-token') });
  });

  it('a version added after startup is refused until the archiver restarts (fail closed)', async () => {
    const t = fakeTransit();
    const r = await configured(t);
    if (!r.ok) throw new Error(r.error);
    t.rotate();
    await expect(r.config.signer.prepare!()).rejects.toThrow(/restart/);
  });

  it('signs with the pinned version only', async () => {
    const t = fakeTransit();
    t.rotate();
    const r = await configured(t);
    if (!r.ok) throw new Error(r.error);
    await r.config.signer.prepare!();
    const sig = await r.config.signer.sign(Buffer.from('m'));
    expect(verify(null, Buffer.from('m'), t.versions.get(2)!.publicKey, sig)).toBe(true);
  });
});
