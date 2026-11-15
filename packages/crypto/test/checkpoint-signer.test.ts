import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CheckpointKeyring, Ed25519CheckpointSigner, keyId } from '../src/index.ts';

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
    expect(ring.fingerprints()).toEqual([{ kid: fp.slice(0, 16), fingerprint: fp }]);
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
