// Spec 021 AC8: the verifier's BigInt SM2 agrees with packages/crypto (200 random vectors, the OpenSSL cross vector),
// and handles the special cases: P = G (Shamir's G + P is a doubling), P = −G (G + P is infinity), a signature whose
// s·G + t·P is infinity, compressed / hybrid SPKI and non-canonical base64url.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Sm2PrivateKey, SM2_ID } from '@guling/crypto';
import { be32, digestE, signWithK, SM2P256, spkiOf } from '../../../packages/crypto/src/sm2-internal.ts';
import { fromAffine, jacAdd, jacDouble, parsePackage, sm2Digest, sm2PointFromSpki, sm2Verify, sm2VerifyPoint, toAffine, FormatError } from '../src/verify.ts';
import { makeWorld, packageRecords, plaintext } from './build-package.ts';

const H = (s: string) => BigInt(`0x${s}`);
const MSG = Buffer.from('message digest');
const n = SM2P256.n;
const affineOf = (P: { toAffine(): { x: bigint; y: bigint } }) => P.toAffine();
const mod = (v: bigint) => ((v % n) + n) % n;
function inv(a: bigint): bigint {
  let [r0, r1, s0, s1] = [mod(a), n, 1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  return mod(s0);
}

describe('REQ-AUD-003 校验工具 SM2 与 packages/crypto 一致、P = G / P = −G / 无穷远点 / 压缩与混合 SPKI / 非规范 base64url 被拒', () => {
  it('the OpenSSL cross vector (recommended curve, default id, "message digest") verifies in the tool', () => {
    const d = H('3945208F7B2144B13F36E38AC6D39F95889393692860B51A42FB81EF4DF7C5B8');
    const P = SM2P256.Point.BASE.multiply(d);
    const sig = Buffer.concat([be32(H('F5A03B0648D2C4630EEAC513E1BB81A15944DA3827D5B74143AC7EACEEE720B3')), be32(H('B1B6AA29DF212FD8763182BC0D421CA1BB9038FD1F7F42D4840B69C485BBC1AA'))]);
    const A = sm2PointFromSpki(spkiOf(P));
    expect(sm2Digest(A, MSG)).toBe(digestE(SM2P256, SM2_ID.checkpoint, P, MSG));
    expect(sm2Verify(A, MSG, sig)).toBe(true);
    sig[63] = sig[63]! ^ 1;
    expect(sm2Verify(A, MSG, sig)).toBe(false);
  });

  it('200 random vectors: both implementations accept genuine signatures and reject tampered ones and random r ‖ s', { timeout: 60_000 }, () => {
    for (let i = 0; i < 200; i++) {
      const key = Sm2PrivateKey.generate();
      const msg = randomBytes(1 + (i % 97));
      const sig = key.sign(SM2_ID.checkpoint, msg);
      const A = sm2PointFromSpki(key.publicKey.spki());
      expect(sm2Verify(A, msg, sig)).toBe(true);
      const bad = Buffer.from(sig);
      bad[i % 64] = bad[i % 64]! ^ (1 << (i % 8));
      expect(sm2Verify(A, msg, bad)).toBe(key.publicKey.verify(SM2_ID.checkpoint, msg, bad));
      const rnd = randomBytes(64);
      expect(sm2Verify(A, msg, rnd)).toBe(key.publicKey.verify(SM2_ID.checkpoint, msg, rnd));
      expect(sm2Verify(A, msg, rnd)).toBe(false);
    }
  });

  it('P = G: the Shamir precomputation G + P doubles; a valid signature verifies, an invalid one does not', () => {
    const G = affineOf(SM2P256.Point.BASE);
    expect(toAffine(jacAdd(fromAffine(G), fromAffine(G)))).toEqual(toAffine(jacDouble(fromAffine(G))));
    const e = sm2Digest(G, MSG);
    let sig: { r: bigint; s: bigint } | undefined;
    for (let k = 7n; sig === undefined; k++) sig = signWithK(SM2P256, 1n, e, k);
    expect(sm2VerifyPoint(G, e, sig.r, sig.s)).toBe(true);
    expect(sm2VerifyPoint(G, e, sig.r, mod(sig.s + 1n))).toBe(false);
    // the key-level reader refuses ±G as a public key (consistent with packages/crypto, security review)
    expect(() => sm2PointFromSpki(spkiOf(SM2P256.Point.BASE))).toThrow(FormatError);
  });

  it('P = −G: G + P is infinity; no signature verifies; the SPKI reader refuses −G', () => {
    const negG = affineOf(SM2P256.Point.BASE.negate());
    expect(toAffine(jacAdd(fromAffine(affineOf(SM2P256.Point.BASE)), fromAffine(negG)))).toBeUndefined();
    const e = sm2Digest(negG, MSG);
    for (let i = 1n; i < 20n; i++) expect(sm2VerifyPoint(negG, e, i * 1234567n, i * 7654321n)).toBe(false);
    expect(() => sm2PointFromSpki(spkiOf(SM2P256.Point.BASE.negate()))).toThrow(FormatError);
  });

  it('a constructed signature with s·G + t·P at infinity is refused', () => {
    const r = H('1111111111111111111111111111111111111111111111111111111111111111');
    const s = H('2222222222222222222222222222222222222222222222222222222222222222');
    const t = mod(r + s);
    const P = SM2P256.Point.BASE.multiply(mod(s * inv(t))).negate();
    const A = affineOf(P);
    expect(sm2VerifyPoint(A, sm2Digest(A, MSG), r, s)).toBe(false);
    // and the same holds in packages/crypto
    expect(Sm2PrivateKey.generate().publicKey.verify(SM2_ID.checkpoint, MSG, Buffer.concat([be32(r), be32(s)]))).toBe(false);
  });

  it('compressed (02 / 03) and hybrid (06 / 07) SPKI, trailing bytes and an off-curve point are refused', () => {
    const P = Sm2PrivateKey.generate().publicKey.point;
    const good = spkiOf(P);
    expect(() => sm2PointFromSpki(good)).not.toThrow();
    for (const prefix of [2, 3, 6, 7]) {
      const x = Buffer.from(good);
      x[good.length - 65] = prefix;
      expect(() => sm2PointFromSpki(x), String(prefix)).toThrow(FormatError);
    }
    const compressed = Buffer.concat([Buffer.from('3039301306072a8648ce3d020106082a811ccf5501822d032200', 'hex'), Buffer.from(P.toBytes(true))]);
    expect(() => sm2PointFromSpki(compressed)).toThrow(FormatError);
    expect(() => sm2PointFromSpki(Buffer.concat([good, Buffer.from([0])]))).toThrow(FormatError);
    const off = Buffer.from(good);
    off[good.length - 1] = off[good.length - 1]! ^ 1;
    expect(() => sm2PointFromSpki(off)).toThrow(/曲线/);
  });

  it('a non-canonical base64url signature (unused low bits set) is a format error', () => {
    const world = makeWorld({ periods: 2, switchAt: 1 });
    const records = packageRecords(world, { v2: true });
    const cp = records.find((r) => r.t === 'checkpoint')!;
    const sig = cp.signature as string;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(sig.at(-1)!);
    cp.signature = sig.slice(0, -1) + alphabet[last ^ 1];
    expect(Buffer.from(cp.signature as string, 'base64url').equals(Buffer.from(sig, 'base64url'))).toBe(true);
    expect(() => parsePackage(plaintext(records))).toThrow(/规范 base64url/);
  });
});
