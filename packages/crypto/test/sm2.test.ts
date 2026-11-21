// Spec 021 AC2: SM2 — GB/T 32918.2 Annex A (example curve), the recommended-curve OpenSSL cross vector, the counter-example
// matrix, hedged k, private-key range, key formats and the export set.
import { createECDH, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as api from '../src/index.ts';
import { Sm2PrivateKey, Sm2PublicKey, SM2_ID, sm2SignatureFromDer, sm2SignatureToDer } from '../src/sm2.ts';
import { digestE, EXAMPLE_CURVE, be32, randomScalar, signWithK, SM2P256, validScalar, verifyRaw, za, pointFromSpki, spkiOf, type Point } from '../src/sm2-internal.ts';

const H = (s: string) => BigInt(`0x${s}`);
const MSG = Buffer.from('message digest');
const toRS = (r: bigint, s: bigint) => Buffer.concat([be32(r), be32(s)]);
const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), body.length < 128 ? Buffer.from([body.length]) : Buffer.from([0x81, body.length]), body]);

describe('NFR-CMP-001 SM2 国标向量、反例矩阵、对冲 k、私钥范围、导出集合', () => {
  it('GB/T 32918.2-2016 Annex A on the example curve: Z_A, e, r, s', () => {
    const c = EXAMPLE_CURVE;
    const d = H('128B2FA8BD433C6C068C8D803DFF79792A519A55171B1B650C23661D15897263');
    const P = c.Point.BASE.multiply(d);
    expect(be32(P.toAffine().x).toString('hex').toUpperCase()).toBe('0AE4C7798AA0F119471BEE11825BE46202BB79E2A5844495E97C04FF4DF2548A');
    expect(be32(P.toAffine().y).toString('hex').toUpperCase()).toBe('7C0240F88F1CD4E16352A73C17B7F16F07353E53A176D684A9FE0C6BB798E857');
    const id = Buffer.from('ALICE123@YAHOO.COM');
    expect(za(c, id, P).toString('hex').toUpperCase()).toBe('F4A38489E32B45B6F876E3AC2168CA392362DC8F23459C1D1146FC3DBFB7BC9A');
    const e = digestE(c, id, P, MSG);
    expect(be32(e).toString('hex').toUpperCase()).toBe('B524F552CD82B8B028476E005C377FB19A87E6FC682D48BB5D42E3D9B9EFFE76');
    const sig = signWithK(c, d, e, H('6CB28D99385C175C94F94E934817663FC176D925DD72B727260DBAAE1FB2F96F'))!;
    expect(be32(sig.r).toString('hex').toUpperCase()).toBe('40F1EC59F793D9F49E09DCEF49130D4194F79FB1EED2CAA55BACDB49C4E755D1');
    expect(be32(sig.s).toString('hex').toUpperCase()).toBe('6FC6DAC32C5D5CF10C77DFB20F7C2EB667A457872FB09EC56327A67EC7DEEBE7');
    expect(verifyRaw(c, P, e, sig.r, sig.s)).toBe(true);
  });

  it('recommended curve, default id, "message digest", fixed d and k: OpenSSL cross vector (test/sm2_internal_test.c)', () => {
    const d = H('3945208F7B2144B13F36E38AC6D39F95889393692860B51A42FB81EF4DF7C5B8');
    const P = SM2P256.Point.BASE.multiply(d);
    const e = digestE(SM2P256, SM2_ID.checkpoint, P, MSG);
    const sig = signWithK(SM2P256, d, e, H('59276E27D506861A16680F3AD9C02DCCEF3CC1FA3CDBE4CE6D54B80DEAC1BC21'))!;
    expect(be32(sig.r).toString('hex').toUpperCase()).toBe('F5A03B0648D2C4630EEAC513E1BB81A15944DA3827D5B74143AC7EACEEE720B3');
    expect(be32(sig.s).toString('hex').toUpperCase()).toBe('B1B6AA29DF212FD8763182BC0D421CA1BB9038FD1F7F42D4840B69C485BBC1AA');
    const pub = Sm2PublicKey.fromSpki(spkiOf(P));
    expect(pub.verify(SM2_ID.checkpoint, MSG, toRS(sig.r, sig.s))).toBe(true);
  });

  it('the recommended base point equals createECDH("SM2")', () => {
    const e = createECDH('SM2');
    e.setPrivateKey(be32(1n));
    expect(e.getPublicKey().equals(Buffer.from(SM2P256.Point.BASE.toBytes(false)))).toBe(true);
  });

  it('counter-examples all fail: r or s 0 or ≥ n, r + s = n, wrong id, s → n − s, wrong length, bad DER', () => {
    const key = Sm2PrivateKey.generate();
    const pub = key.publicKey;
    const sig = key.sign(SM2_ID.serviceToken, MSG);
    expect(pub.verify(SM2_ID.serviceToken, MSG, sig)).toBe(true);
    const n = SM2P256.n;
    const r = BigInt(`0x${sig.subarray(0, 32).toString('hex')}`);
    const s = BigInt(`0x${sig.subarray(32).toString('hex')}`);
    for (const [rr, ss] of [[0n, s], [r, 0n], [n, s], [r, n], [r + n, s], [r, n - r], [r, n - s]] as const) {
      expect(pub.verify(SM2_ID.serviceToken, MSG, Buffer.concat([be32(rr % 2n ** 256n), be32(ss % 2n ** 256n)])), `${rr} ${ss}`).toBe(false);
    }
    expect(pub.verify(Buffer.from('1234567812345679'), MSG, sig)).toBe(false);
    expect(pub.verify(SM2_ID.serviceToken, Buffer.from('message digesT'), sig)).toBe(false);
    expect(pub.verify(SM2_ID.serviceToken, MSG, sig.subarray(0, 63))).toBe(false);
    expect(pub.verify(SM2_ID.serviceToken, MSG, Buffer.concat([sig, Buffer.from([0])]))).toBe(false);
    const d = sm2SignatureToDer(sig);
    expect(pub.verifyDer(SM2_ID.serviceToken, MSG, d)).toBe(true);
    expect(sm2SignatureFromDer(d).equals(sig)).toBe(true);
    expect(pub.verifyDer(SM2_ID.serviceToken, MSG, Buffer.concat([d, Buffer.from([0])]))).toBe(false);
    // Non-minimal length (0x81 for a short length) and a superfluous leading zero in an integer.
    const longLen = Buffer.concat([Buffer.from([0x30, 0x81, d[1]!]), d.subarray(2)]);
    expect(pub.verifyDer(SM2_ID.serviceToken, MSG, longLen)).toBe(false);
    const ri = d.subarray(2, 4 + d[3]!);
    if (!(ri[2]! & 0x80)) {
      const padded = Buffer.concat([Buffer.from([0x02, ri[1]! + 1, 0]), ri.subarray(2)]);
      const rest = d.subarray(4 + d[3]!);
      expect(pub.verifyDer(SM2_ID.serviceToken, MSG, Buffer.concat([Buffer.from([0x30, padded.length + rest.length]), padded, rest]))).toBe(false);
    }
  });

  it('invalid public keys are refused: not on the curve, coordinate ≥ p, infinity, compressed', () => {
    const P = Sm2PrivateKey.generate().publicKey.point;
    const raw = Buffer.from(P.toBytes(false));
    const off = Buffer.from(raw);
    off[64]! ^= 1;
    expect(() => Sm2PublicKey.fromUncompressed(off)).toThrow();
    const big = Buffer.concat([Buffer.from([4]), be32(SM2P256.p + 1n - 1n), raw.subarray(33)]);
    expect(() => Sm2PublicKey.fromUncompressed(big)).toThrow(/out of range/);
    expect(() => Sm2PublicKey.fromUncompressed(Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]))).toThrow();
    expect(() => Sm2PublicKey.fromUncompressed(Buffer.from(P.toBytes(true)))).toThrow(/65-byte/);
    const spki = spkiOf(P);
    expect(() => pointFromSpki(SM2P256, Buffer.concat([spki, Buffer.from([0])]))).toThrow();
  });

  it('security review: P = G and P = −G are refused; hybrid (0x06 / 0x07) SPKI is refused', () => {
    const G = SM2P256.Point.BASE;
    expect(() => Sm2PublicKey.fromUncompressed(Buffer.from(G.toBytes(false)))).toThrow(/invalid public key/);
    expect(() => Sm2PublicKey.fromUncompressed(Buffer.from(G.negate().toBytes(false)))).toThrow(/invalid public key/);
    expect(() => Sm2PublicKey.fromSpki(spkiOf(G))).toThrow(/invalid public key/);
    const P = Sm2PrivateKey.generate().publicKey.point;
    for (const prefix of [6, 7]) {
      const spki = Buffer.from(spkiOf(P));
      spki[spki.length - 65] = prefix;
      expect(() => Sm2PublicKey.fromSpki(spki), String(prefix)).toThrow(/65-byte uncompressed/);
    }
  });

  it('security review: a DER signature with r or s = 0 is refused; PEM must be canonical base64', () => {
    const zeroR = Buffer.from('3006020100020101', 'hex');
    const zeroS = Buffer.from('3006020101020100', 'hex');
    expect(() => sm2SignatureFromDer(zeroR)).toThrow(/out of range/);
    expect(() => sm2SignatureFromDer(zeroS)).toThrow(/out of range/);
    const key = Sm2PrivateKey.generate();
    const pem = key.publicKey.pem();
    // A non-canonical final quantum: flip the unused low bits of the last data character before the padding.
    const lines = pem.trim().split('\n');
    const body = lines.slice(1, -1).join('');
    const last = body.replace(/=+$/, '').length - 1;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const idx = alphabet.indexOf(body[last]!);
    const tweaked = body.slice(0, last) + alphabet[idx ^ 1] + body.slice(last + 1);
    expect(Buffer.from(tweaked, 'base64').equals(Buffer.from(body, 'base64'))).toBe(true);
    expect(() => Sm2PublicKey.fromPem(`-----BEGIN PUBLIC KEY-----\n${tweaked}\n-----END PUBLIC KEY-----\n`)).toThrow(/canonical/);
    expect(Sm2PublicKey.fromPem(pem).fingerprint()).toBe(key.publicKey.fingerprint());
  });

  it('security review: PKCS#8 with optional fields repeated or out of order, or a non-SEQUENCE algorithm, is refused', () => {
    const key = Sm2PrivateKey.generate();
    const der = Buffer.from(key.pem().replace(/-----[^-]+-----|\s/g, ''), 'base64');
    // Rebuild PKCS#8 around the same scalar with chosen optional fields.
    const pubBits = tlv(0x03, Buffer.concat([Buffer.from([0]), Buffer.from(key.publicKey.point.toBytes(false))]));
    const ver = Buffer.from('020101', 'hex');
    const scalarStart = der.indexOf(Buffer.from([0x04, 0x20]), 20) + 2;
    const scalar = der.subarray(scalarStart, scalarStart + 32);
    const curve = tlv(0xa0, Buffer.from('06082a811ccf5501822d', 'hex'));
    const algId = Buffer.from('301306072a8648ce3d020106082a811ccf5501822d', 'hex');
    const pkcs8 = (fields: Buffer[], alg = algId) => {
      const ec = tlv(0x30, Buffer.concat([ver, tlv(0x04, scalar), ...fields]));
      const body = Buffer.concat([Buffer.from('020100', 'hex'), alg, tlv(0x04, ec)]);
      return `-----BEGIN PRIVATE KEY-----\n${tlv(0x30, body).toString('base64')}\n-----END PRIVATE KEY-----\n`;
    };
    expect(Sm2PrivateKey.fromPem(pkcs8([curve, tlv(0xa1, pubBits)])).publicKey.fingerprint()).toBe(key.publicKey.fingerprint());
    expect(() => Sm2PrivateKey.fromPem(pkcs8([tlv(0xa1, pubBits), curve]))).toThrow(/order/);
    expect(() => Sm2PrivateKey.fromPem(pkcs8([curve, curve]))).toThrow(/order|repeated/);
    expect(() => Sm2PrivateKey.fromPem(pkcs8([tlv(0xa1, pubBits), tlv(0xa1, pubBits)]))).toThrow(/order|repeated/);
    const setAlg = Buffer.from(algId);
    setAlg[0] = 0x31;
    expect(() => Sm2PrivateKey.fromPem(pkcs8([], setAlg))).toThrow(/not an SM2/);
  });

  it('hedged k: two signatures of one message differ and both verify; private keys in [1, n − 2]', () => {
    const key = Sm2PrivateKey.generate();
    const a = key.sign(SM2_ID.modelToken, MSG);
    const b = key.sign(SM2_ID.modelToken, MSG);
    expect(a.equals(b)).toBe(false);
    expect(key.publicKey.verify(SM2_ID.modelToken, MSG, a) && key.publicKey.verify(SM2_ID.modelToken, MSG, b)).toBe(true);
    expect(validScalar(SM2P256, SM2P256.n - 1n)).toBe(false);
    expect(validScalar(SM2P256, 0n)).toBe(false);
    for (let i = 0; i < 20; i++) expect(validScalar(SM2P256, randomScalar(SM2P256))).toBe(true);
  });

  it('PEM / DER: Node-generated SM2 keys are read; our PKCS#8 and SPKI read back in Node; the pair is checked', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'SM2' });
    const key = Sm2PrivateKey.fromPem(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);
    expect(key.publicKey.point.equals(Sm2PublicKey.fromPem(publicKey.export({ type: 'spki', format: 'pem' }) as string).point)).toBe(true);
    const back = Sm2PrivateKey.fromPem(key.pem());
    expect(back.publicKey.fingerprint()).toBe(key.publicKey.fingerprint());
    expect(Sm2PublicKey.fromPem(key.publicKey.pem()).fingerprint()).toBe(key.publicKey.fingerprint());
    expect(() => Sm2PrivateKey.fromPem(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)).toThrow(/not an SM2/);
  });

  it('the export set: no fixed-k seam in index.ts', () => {
    const names = Object.keys(api);
    for (const forbidden of ['signWithK', 'hedgedK', 'EXAMPLE_CURVE', 'digestE']) expect(names).not.toContain(forbidden);
    expect(names).toEqual(expect.arrayContaining(['Sm2PrivateKey', 'Sm2PublicKey', 'SM2_ID']));
  });
});
export type { Point };
