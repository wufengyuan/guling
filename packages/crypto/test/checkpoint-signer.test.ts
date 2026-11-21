import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CheckpointKeyring, Ed25519CheckpointSigner, INTL, keyId, SM, Sm2CheckpointSigner, Sm2PrivateKey, SM2_ID, sm3Hex, verifiersFor } from '../src/index.ts';

/** The sm suite's keyring (Ed25519 and SM2 accepted). */
const smRing = (text: string, forbidden: readonly string[] = []) => CheckpointKeyring.fromPemBundle(text, forbidden, undefined, verifiersFor(SM).checkpointSigAlgs);

const pair = (type: 'ed25519' | 'ec' = 'ed25519') => {
  const { privateKey, publicKey } = type === 'ec' ? generateKeyPairSync('ec', { namedCurve: 'P-256' }) : generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};

describe('REQ-AUD-003 / NFR-SEC-005 检查点签名密钥（规格 018 AC4）', () => {
  it('kid is the first 16 hex characters of SHA-256(SPKI DER) and the fingerprint the full digest', () => {
    const k = pair();
    const ring = CheckpointKeyring.fromPemBundle(k.pub);
    const der = createPublicKey(k.pub).export({ type: 'spki', format: 'der' });
    const fp = createHash('sha256').update(der).digest('hex');
    expect(ring.fingerprints()).toEqual([{ kid: fp.slice(0, 16), fingerprint: fp, alg: 'Ed25519', fingerprintAlg: 'sha256' }]);
    expect(keyId(createPublicKey(k.pub))).toBe(fp.slice(0, 16));
  });

  it('signs with Ed25519 and the keyring verifies by kid; a changed byte or another kid fails', () => {
    const k = pair();
    const ring = CheckpointKeyring.fromPemBundle(`${pair().pub}\n${k.pub}`);
    const signer = Ed25519CheckpointSigner.fromPem(k.priv, ring, []);
    const bytes = Buffer.from('{"synthetic":true}');
    const sig = signer.sign(bytes);
    expect(sig).toHaveLength(64);
    expect(verify(null, bytes, createPublicKey(k.pub), sig)).toBe(true);
    expect(ring.verify(signer.kid, bytes, sig)).toBe(true);
    expect(ring.verify(signer.kid, Buffer.from('{"synthetic":false}'), sig)).toBe(false);
    expect(ring.verify('0000000000000000', bytes, sig)).toBe(false);
    expect(ring.verify(signer.kid, bytes, sig.subarray(0, 63))).toBe(false);
  });

  it('refuses an empty bundle, non-Ed25519 keys, duplicate kids, foreign text and service-token keys', () => {
    const k = pair();
    const service = pair();
    expect(() => CheckpointKeyring.fromPemBundle('')).toThrow(/empty/);
    expect(() => CheckpointKeyring.fromPemBundle(pair('ec').pub)).toThrow(/Ed25519/);
    expect(() => CheckpointKeyring.fromPemBundle(`${k.pub}${k.pub}`)).toThrow(/duplicate/);
    expect(() => CheckpointKeyring.fromPemBundle(`${k.pub}\nnot a key`)).toThrow(/other than/);
    expect(() => CheckpointKeyring.fromPemBundle(`${k.pub}${service.pub}`, [service.pub])).toThrow(/service-token/);
  });

  it('the signer refuses a non-Ed25519 key, a key not in the bundle and a service-token key', () => {
    const k = pair();
    const other = pair();
    const ring = CheckpointKeyring.fromPemBundle(other.pub);
    expect(() => Ed25519CheckpointSigner.fromPem(k.priv, ring, [])).toThrow(/does not pair/);
    expect(() => Ed25519CheckpointSigner.fromPem(pair('ec').priv, ring, [])).toThrow(/Ed25519/);
    expect(() => Ed25519CheckpointSigner.fromPem('garbage', ring, [])).toThrow(/readable/);
    expect(() => Ed25519CheckpointSigner.fromPem(other.priv, ring, [other.pub])).toThrow(/service-token/);
  });
});

const sm2 = () => {
  const k = Sm2PrivateKey.generate();
  return { priv: k.pem(), pub: k.publicKey.pem(), key: k };
};

describe('NFR-SEC-005 SM2 检查点签名器与双算法公钥环：kid 为 SM3 前缀、跨算法重复 kid 与等于服务令牌公钥被拒、签名后本地验证', () => {

  it('intl (the default set) refuses an SM2 key, alone or in a mixed bundle: SM2 keys exist only after a switch', () => {
    const s = sm2();
    expect(() => CheckpointKeyring.fromPemBundle(s.pub)).toThrow(/SM2 is not allowed by the crypto suite/);
    expect(() => CheckpointKeyring.fromPemBundle(`${pair().pub}${s.pub}`, [], undefined, verifiersFor(INTL).checkpointSigAlgs)).toThrow(/not allowed/);
    expect(() => smRing(`${pair().pub}${s.pub}`)).not.toThrow();
  });

  it('an SM2 key: kid = first 16 hex characters of SM3(SPKI DER), fingerprint = full SM3, alg SM2', () => {
    const k = sm2();
    const ring = smRing(k.pub);
    const fp = sm3Hex(k.key.publicKey.spki());
    expect(ring.fingerprints()).toEqual([{ kid: fp.slice(0, 16), fingerprint: fp, alg: 'SM2', fingerprintAlg: 'sm3' }]);
    expect(ring.alg(fp.slice(0, 16))).toBe('SM2');
  });

  it('a mixed bundle carries both algorithms; each kid verifies only with its own algorithm', () => {
    const e = pair();
    const s = sm2();
    const ring = smRing(`${e.pub}${s.pub}`);
    expect(ring.fingerprints().map((f) => [f.alg, f.fingerprintAlg])).toEqual([
      ['Ed25519', 'sha256'],
      ['SM2', 'sm3'],
    ]);
    const signer = Sm2CheckpointSigner.fromPem(s.priv, ring, []);
    expect(signer.alg).toBe('SM2');
    const bytes = Buffer.from('{"synthetic":true}');
    const sig = signer.sign(bytes);
    expect(sig).toHaveLength(64);
    expect(s.key.publicKey.verify(SM2_ID.checkpoint, bytes, sig)).toBe(true);
    expect(ring.verify(signer.kid, bytes, sig)).toBe(true);
    expect(ring.verify(signer.kid, Buffer.from('{"synthetic":false}'), sig)).toBe(false);
    // an Ed25519 signature presented under the SM2 kid is not tried with Ed25519
    const ed = Ed25519CheckpointSigner.fromPem(e.priv, ring, []);
    expect(ring.verify(signer.kid, bytes, ed.sign(bytes))).toBe(false);
    expect(ring.verify(ed.kid, bytes, sig)).toBe(false);
  });

  it('refuses an SM2 key equal to an SM2 or Ed25519 service-token key, and duplicate SM2 keys', () => {
    const s = sm2();
    const service = sm2();
    expect(() => smRing(`${s.pub}${service.pub}`, [service.pub])).toThrow(/service-token/);
    expect(() => smRing(`${s.pub}${s.pub}`)).toThrow(/duplicate/);
    expect(() => smRing(s.pub, [pair().pub, service.pub])).not.toThrow();
    expect(() => Sm2CheckpointSigner.fromPem(s.priv, smRing(s.pub), [s.pub])).toThrow(/service-token/);
  });

  it('the SM2 signer refuses a key not in the bundle and a non-SM2 key', () => {
    const s = sm2();
    const ring = smRing(sm2().pub);
    expect(() => Sm2CheckpointSigner.fromPem(s.priv, ring, [])).toThrow(/does not pair/);
    expect(() => Sm2CheckpointSigner.fromPem(pair().priv, ring, [])).toThrow(/SM2/);
  });

  it('the signer verifies its own signature with the public key before returning it', () => {
    const s = sm2();
    const signer = Sm2CheckpointSigner.fromPem(s.priv, smRing(s.pub), []);
    const bytes = Buffer.from('{"synthetic":1}');
    expect(s.key.publicKey.verify(SM2_ID.checkpoint, bytes, signer.sign(bytes))).toBe(true);
  });
});
