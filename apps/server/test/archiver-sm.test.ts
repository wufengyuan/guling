// Spec 021 AC7: under the sm suite the archiver signs v 3 checkpoints with SM2 only; a missing or Ed25519 signing key
// refuses (never a fallback to Ed25519), and the SM2 audit key must differ from the SM2 service-token keys too.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ArchiveService } from '@guling/core';
import { SM, Sm2PrivateKey, verifiersFor } from '@guling/crypto';
import { validateArchiverConfig, type ArchiverSecrets } from '../src/archive/config.ts';
import { sm2CheckpointMaterial } from '../src/audit-keys.ts';

/** The sm suite's checkpoint key algorithms (Ed25519 history and SM2). */
const SM_ALGS = verifiersFor(SM).checkpointSigAlgs;

const ed = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const sm2 = () => {
  const k = Sm2PrivateKey.generate();
  return { priv: k.pem(), pub: k.publicKey.pem() };
};
const legacy = ed();
const audit = sm2();
const server = { ed: ed(), sm2: sm2() };
const dataPlane = { ed: ed(), sm2: sm2() };
const secrets = (over: Partial<ArchiverSecrets> = {}): ArchiverSecrets => ({
  auditPublicKeys: `${legacy.pub}${audit.pub}`,
  serverPublicKey: server.ed.pub,
  dataPlanePublicKey: dataPlane.ed.pub,
  peerSm2PublicKeys: [server.sm2.pub, dataPlane.sm2.pub],
  s3SecretKey: 'synthetic-s3-secret',
  signer: { privatePem: audit.priv, alg: 'SM2' },
  ...over,
});
const env = {
  DATABASE_URL: 'postgres://guling_archiver@172.30.10.70:5432/guling',
  ARCHIVE_S3_ACCESS_KEY: 'guling-archiver',
  ARCHIVE_S3_ENDPOINT: 'http://172.30.50.10:8333',
  GULING_ALLOW_INSECURE_S3: '1',
  NODE_ENV: 'development',
} as Record<string, string | undefined>;

describe('NFR-SEC-005 sm 下 archiver 写 v3、签名能力缺失即失败不改用 Ed25519', () => {
  it('an SM2 signing key pairs with the bundle (Ed25519 history kept for verification) and signs SM2', () => {
    const r = validateArchiverConfig(env, secrets(), SM_ALGS);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.signer.alg).toBe('SM2');
    expect(r.config.keyring.fingerprints().map((f) => f.alg).toSorted()).toEqual(['Ed25519', 'SM2']);
    expect(r.config.publicKeysPem.size).toBe(2);
  });

  it('the SM2 audit key equal to an SM2 service-token key is refused', () => {
    const r = validateArchiverConfig(env, secrets({ auditPublicKeys: `${audit.pub}${server.sm2.pub}`, signer: { privatePem: server.sm2.priv, alg: 'SM2' } }), SM_ALGS);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('service-token') });
  });

  it('an Ed25519 key offered as the SM2 signer is refused; an sm archive service refuses an Ed25519 signer', () => {
    expect(validateArchiverConfig(env, secrets({ signer: { privatePem: legacy.priv, alg: 'SM2' } }), SM_ALGS)).toMatchObject({ ok: false, error: expect.stringContaining('SM2') });
    const intl = validateArchiverConfig(env, secrets({ signer: { privatePem: legacy.priv } }), SM_ALGS);
    expect(intl.ok).toBe(true);
    if (!intl.ok) return;
    const deps = { tenants: {}, lock: {}, checkpoints: {}, audit: {}, events: {}, deks: {}, retention: {}, archive: {}, keys: intl.config.keyring, publicKeysPem: new Map(), config: { retentionDays: 186, maxLagDays: 3 }, log: () => undefined } as unknown as ConstructorParameters<typeof ArchiveService>[0];
    expect(() => new ArchiveService({ ...deps, signer: intl.config.signer, suite: SM })).toThrow(/does not match/);
  });

  it('intl (the default set) refuses an SM2 key in the bundle and an SM2 signer: SM2 checkpoint keys exist only under sm', () => {
    expect(validateArchiverConfig(env, secrets())).toMatchObject({ ok: false, error: expect.stringContaining('SM2 is not allowed by the crypto suite') });
    expect(validateArchiverConfig(env, secrets({ auditPublicKeys: legacy.pub, signer: { privatePem: legacy.priv } })).ok).toBe(true);
  });

  it('the SM2 key material comes from archiver/checkpoint-sm2: state names the current version; a missing entry fails closed', async () => {
    const store = new Map<string, Record<string, string>>([
      ['archiver/checkpoint-sm2/state', { current: '2', publicKeysPem: `${sm2().pub}${audit.pub}` }],
      ['archiver/checkpoint-sm2/v2', { privateKeyPem: audit.priv }],
    ]);
    const source = { read: async (_m: string, path: string, field: string) => {
      const v = store.get(path)?.[field];
      if (v === undefined) throw new Error('secret unavailable');
      return v;
    } };
    const m = await sm2CheckpointMaterial(source);
    expect(m.privatePem).toBe(audit.priv);
    expect(m.publicKeysPem).toContain(audit.pub.trim());
    store.delete('archiver/checkpoint-sm2/v2');
    await expect(sm2CheckpointMaterial(source)).rejects.toThrow();
    store.set('archiver/checkpoint-sm2/state', { current: 'x', publicKeysPem: audit.pub });
    await expect(sm2CheckpointMaterial(source)).rejects.toThrow(/version/);
  });
});
