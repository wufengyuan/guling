// SM2 internals (ADR-0026 "SM2 规范"; GB/T 32918.1–.5, GM/T 0009) over @noble/curves' generic short-Weierstrass point
// arithmetic. Test seam: `signWithK` (fixed k for the national-standard examples) lives here and is NOT exported by
// index.ts; production signing goes through `sign`, whose k is hedged (HMAC-SM3-DRBG over d ‖ e ‖ 32 CSPRNG bytes).
// Secret scalars (d, k) are multiplied only with `multiply` (fixed-window); `multiplyUnsafe` / `mulAddUnsafe` only for
// public scalars in verification. BigInt arithmetic is not constant-time (R30); the inversion of 1 + d is blinded.
import { randomBytes } from 'node:crypto';
import { weierstrass, type WeierstrassPoint, type WeierstrassPointCons } from '@noble/curves/abstract/weierstrass.js';
import { hmacSm3, sm3 } from './sm-primitives.ts';

export interface Sm2Curve {
  readonly p: bigint;
  readonly a: bigint;
  readonly b: bigint;
  readonly n: bigint;
  readonly Gx: bigint;
  readonly Gy: bigint;
  readonly Point: WeierstrassPointCons<bigint>;
}
export type Point = WeierstrassPoint<bigint>;

function curve(p: string, a: string, b: string, n: string, gx: string, gy: string): Sm2Curve {
  const c = { p: BigInt(`0x${p}`), a: BigInt(`0x${a}`), b: BigInt(`0x${b}`), n: BigInt(`0x${n}`), Gx: BigInt(`0x${gx}`), Gy: BigInt(`0x${gy}`) };
  return { ...c, Point: weierstrass({ p: c.p, n: c.n, h: 1n, a: c.a, b: c.b, Gx: c.Gx, Gy: c.Gy }) };
}

/** GB/T 32918.5-2017 recommended curve. */
export const SM2P256 = curve(
  'FFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFF',
  'FFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF00000000FFFFFFFFFFFFFFFC',
  '28E9FA9E9D9F5E344D5A9E4BCF6509A7F39789F515AB8F92DDBCBD414D940E93',
  'FFFFFFFEFFFFFFFFFFFFFFFFFFFFFFFF7203DF6B21C6052B53BBF40939D54123',
  '32C4AE2C1F1981195F9904466A39C9948FE30BBFF2660BE1715A4589334C74C7',
  'BC3736A2F4F6779C59BDCEE36B692153D0A9877CC62A474002DF32E52139F0A0',
);
/** GB/T 32918.2-2016 Annex A example curve (Fp-256): known-answer tests and the start-up self-test only. */
export const EXAMPLE_CURVE = curve(
  '8542D69E4C044F18E8B92435BF6FF7DE457283915C45517D722EDB8B08F1DFC3',
  '787968B4FA32C3FD2417842E73BBFEFF2F3C848B6831D7E0EC65228B3937E498',
  '63E4C6D3B23B0C849CF84241484BFE48F61D59A5B16BA06E6E12D1DA27C5249A',
  '8542D69E4C044F18E8B92435BF6FF7DD297720630485628D5AE74EE7C32E79B7',
  '421DEBD61B62EAB6746434EBC3CC315E32220B3BADD50BDC4C4E6C147FEDD43D',
  '0680512BCBB42C07D47349D2153B70C4E5D7FDFCBFA36EA1A85841B9E46E09A2',
);

export const be32 = (x: bigint): Buffer => Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
export const toBig = (b: Uint8Array): bigint => (b.length === 0 ? 0n : BigInt(`0x${Buffer.from(b).toString('hex')}`));
const mod = (x: bigint, m: bigint): bigint => ((x % m) + m) % m;
function modPow(base: bigint, exp: bigint, m: bigint): bigint {
  let r = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

/** Z_A = SM3(ENTL ‖ ID ‖ a ‖ b ‖ Gx ‖ Gy ‖ x_A ‖ y_A). */
export function za(c: Sm2Curve, id: Uint8Array, P: Point): Buffer {
  const bits = id.length * 8;
  if (bits > 0xffff) throw new RangeError('sm2: user id too long');
  const { x, y } = P.toAffine();
  return sm3(Buffer.concat([Buffer.from([bits >> 8, bits & 0xff]), id, be32(c.a), be32(c.b), be32(c.Gx), be32(c.Gy), be32(x), be32(y)]));
}
export const digestE = (c: Sm2Curve, id: Uint8Array, P: Point, msg: Uint8Array): bigint => toBig(sm3(Buffer.concat([za(c, id, P), msg])));

/** Public key from a 65-byte uncompressed point: 0x04, coordinates < p, on the curve, not infinity, n·P = O. */
export function pointFromUncompressed(c: Sm2Curve, raw: Uint8Array): Point {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Sm2KeyError('sm2: public key must be a 65-byte uncompressed point');
  const x = toBig(raw.subarray(1, 33));
  const y = toBig(raw.subarray(33));
  if (x >= c.p || y >= c.p) throw new Sm2KeyError('sm2: coordinate out of range');
  const P = c.Point.fromAffine({ x, y });
  P.assertValidity();
  if (P.is0() || !P.multiplyUnsafe(c.n - 1n).add(P).is0()) throw new Sm2KeyError('sm2: invalid public key');
  // P = ±G: private key 1 or n − 1 (security review): never a key this system generates, refused.
  if (P.equals(c.Point.BASE) || P.equals(c.Point.BASE.negate())) throw new Sm2KeyError('sm2: invalid public key');
  return P;
}
export const uncompressed = (P: Point): Buffer => Buffer.from(P.toBytes(false));

export class Sm2KeyError extends Error {
  override name = 'Sm2KeyError';
}

/** Raw signature for a given k; undefined when k must be redrawn (r = 0, r + k = n, s = 0). */
export function signWithK(c: Sm2Curve, d: bigint, e: bigint, k: bigint): { r: bigint; s: bigint } | undefined {
  const { n } = c;
  if (k < 1n || k >= n) return undefined;
  const x1 = c.Point.BASE.multiply(k).toAffine().x;
  const r = mod(e + x1, n);
  if (r === 0n || r + k === n) return undefined;
  // Blinded inversion: (1 + d)^-1 = b · (b · (1 + d))^-1 for a random b ∈ [1, n − 1].
  let blind = 0n;
  while (blind === 0n) blind = mod(toBig(randomBytes(40)), n);
  const inv = mod(blind * modPow(mod(blind * (1n + d), n), n - 2n, n), n);
  const s = mod(inv * mod(k - r * d, n), n);
  if (s === 0n) return undefined;
  return { r, s };
}

/** Hedged k: HMAC-SM3-DRBG (RFC 6979 structure) seeded with d ‖ e ‖ 32 CSPRNG bytes; rejection-sampled to [1, n − 1]. */
export function* hedgedK(c: Sm2Curve, d: bigint, e: bigint, extra: Uint8Array = randomBytes(32)): Generator<bigint> {
  const seed = Buffer.concat([be32(d), be32(mod(e, c.n)), extra]);
  let K: Buffer = Buffer.alloc(32, 0);
  let V: Buffer = Buffer.alloc(32, 1);
  K = hmacSm3(K, Buffer.concat([V, Buffer.from([0]), seed]));
  V = hmacSm3(K, V);
  K = hmacSm3(K, Buffer.concat([V, Buffer.from([1]), seed]));
  V = hmacSm3(K, V);
  for (;;) {
    V = hmacSm3(K, V);
    const k = toBig(V);
    if (k >= 1n && k < c.n) yield k;
    K = hmacSm3(K, Buffer.concat([V, Buffer.from([0])]));
    V = hmacSm3(K, V);
  }
}

export function sign(c: Sm2Curve, d: bigint, e: bigint, extra?: Uint8Array): { r: bigint; s: bigint } {
  for (const k of hedgedK(c, d, e, extra)) {
    const sig = signWithK(c, d, e, k);
    if (sig !== undefined) return sig;
  }
  throw new Error('unreachable');
}

export function verifyRaw(c: Sm2Curve, P: Point, e: bigint, r: bigint, s: bigint): boolean {
  const { n } = c;
  if (r < 1n || r >= n || s < 1n || s >= n) return false;
  const t = mod(r + s, n);
  if (t === 0n) return false;
  const R = c.Point.BASE.mulAddUnsafe(s, P, t);
  if (R.is0()) return false;
  return mod(e + R.toAffine().x, n) === r;
}

/** Private scalar range [1, n − 2] (1 + d invertible). */
export const validScalar = (c: Sm2Curve, d: bigint): boolean => d >= 1n && d <= c.n - 2n;
export function randomScalar(c: Sm2Curve): bigint {
  for (;;) {
    const d = toBig(randomBytes(32));
    if (validScalar(c, d)) return d;
  }
}

// ── DER (strict: minimal lengths, no trailing bytes) ──────────────────────────────────────────────────
export interface Tlv {
  tag: number;
  start: number;
  end: number;
}
export function readTlv(buf: Uint8Array, off: number, limit = buf.length): Tlv {
  if (off + 2 > limit) throw new Sm2KeyError('der: truncated');
  const tag = buf[off]!;
  let len = buf[off + 1]!;
  let p = off + 2;
  if (len & 0x80) {
    const nb = len & 0x7f;
    if (nb === 0 || nb > 2 || p + nb > limit) throw new Sm2KeyError('der: bad length');
    len = 0;
    for (let i = 0; i < nb; i++) len = (len << 8) | buf[p + i]!;
    if (len < 0x80 || (nb === 2 && len < 0x100)) throw new Sm2KeyError('der: non-minimal length');
    p += nb;
  }
  if (p + len > limit) throw new Sm2KeyError('der: truncated');
  return { tag, start: p, end: p + len };
}
function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  return Buffer.from([0x82, n >> 8, n & 0xff]);
}
export const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
function derInt(x: bigint): Buffer {
  let h = x.toString(16);
  if (h.length % 2) h = `0${h}`;
  let b = Buffer.from(h, 'hex');
  if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return der(0x02, b);
}
function readInt(buf: Uint8Array, t: Tlv): bigint {
  if (t.tag !== 0x02 || t.end === t.start) throw new Sm2KeyError('der: integer expected');
  const v = buf.subarray(t.start, t.end);
  if (v[0]! & 0x80) throw new Sm2KeyError('der: negative integer');
  if (v.length > 1 && v[0] === 0 && !(v[1]! & 0x80)) throw new Sm2KeyError('der: non-minimal integer');
  return toBig(v);
}
/** GM/T 0009 SEQUENCE { r, s } — interoperability only. */
export const sigToDer = (r: bigint, s: bigint): Buffer => der(0x30, derInt(r), derInt(s));
export function sigFromDerStrict(buf: Uint8Array): { r: bigint; s: bigint } {
  const seq = readTlv(buf, 0);
  if (seq.tag !== 0x30 || seq.end !== buf.length) throw new Sm2KeyError('der: trailing bytes or not a sequence');
  const ri = readTlv(buf, seq.start, seq.end);
  const si = readTlv(buf, ri.end, seq.end);
  if (si.end !== seq.end) throw new Sm2KeyError('der: trailing bytes in sequence');
  return { r: readInt(buf, ri), s: readInt(buf, si) };
}

export const OID_EC_PUBLIC_KEY = Buffer.from('06072a8648ce3d0201', 'hex');
export const OID_SM2 = Buffer.from('06082a811ccf5501822d', 'hex');
const ALG_ID = der(0x30, OID_EC_PUBLIC_KEY, OID_SM2);
export const spkiOf = (P: Point): Buffer => der(0x30, ALG_ID, der(0x03, Buffer.from([0]), uncompressed(P)));
export const pkcs8Of = (d: bigint, P: Point): Buffer =>
  der(0x30, derInt(0n), ALG_ID, der(0x04, der(0x30, derInt(1n), der(0x04, be32(d)), der(0xa1, der(0x03, Buffer.from([0]), uncompressed(P))))));

/** Exactly SEQUENCE { SEQUENCE { id-ecPublicKey, SM2 }, BIT STRING (0 unused bits) 04 ‖ x ‖ y }. */
export function pointFromSpki(c: Sm2Curve, spki: Uint8Array): Point {
  const seq = readTlv(spki, 0);
  if (seq.tag !== 0x30 || seq.end !== spki.length) throw new Sm2KeyError('spki: not a sequence or trailing bytes');
  const alg = readTlv(spki, seq.start, seq.end);
  if (alg.tag !== 0x30 || !Buffer.from(spki.subarray(seq.start, alg.end)).equals(ALG_ID)) throw new Sm2KeyError('spki: not an SM2 public key');
  const bits = readTlv(spki, alg.end, seq.end);
  if (bits.tag !== 0x03 || bits.end !== seq.end || spki[bits.start] !== 0) throw new Sm2KeyError('spki: bad bit string');
  return pointFromUncompressed(c, spki.subarray(bits.start + 1, bits.end));
}

/** PKCS#8 (as Node / OpenSSL write it): the 32-byte private scalar and the optional embedded public point. */
export function scalarFromPkcs8(buf: Uint8Array): { d: bigint; publicKey?: Uint8Array } {
  const seq = readTlv(buf, 0);
  if (seq.tag !== 0x30 || seq.end !== buf.length) throw new Sm2KeyError('pkcs8: not a sequence or trailing bytes');
  const ver = readTlv(buf, seq.start, seq.end);
  if (readInt(buf, ver) !== 0n) throw new Sm2KeyError('pkcs8: version');
  const alg = readTlv(buf, ver.end, seq.end);
  if (alg.tag !== 0x30 || !Buffer.from(buf.subarray(alg.start, alg.end)).equals(Buffer.concat([OID_EC_PUBLIC_KEY, OID_SM2]))) throw new Sm2KeyError('sm2: not an SM2 private key');
  const oct = readTlv(buf, alg.end, seq.end);
  if (oct.tag !== 0x04 || oct.end !== seq.end) throw new Sm2KeyError('pkcs8: private key octet string expected');
  const ec = readTlv(buf, oct.start, oct.end);
  if (ec.tag !== 0x30 || ec.end !== oct.end) throw new Sm2KeyError('pkcs8: ECPrivateKey expected');
  const v1 = readTlv(buf, ec.start, ec.end);
  if (readInt(buf, v1) !== 1n) throw new Sm2KeyError('pkcs8: ECPrivateKey version');
  const d = readTlv(buf, v1.end, ec.end);
  if (d.tag !== 0x04 || d.end - d.start !== 32) throw new Sm2KeyError('pkcs8: 32-byte private key expected');
  let at = d.end;
  let publicKey: Uint8Array | undefined;
  let last = 0; // [0] then [1], each at most once (security review)
  while (at < ec.end) {
    const f = readTlv(buf, at, ec.end);
    if (f.tag !== 0xa0 && f.tag !== 0xa1) throw new Sm2KeyError('pkcs8: unexpected field');
    if (f.tag <= last) throw new Sm2KeyError('pkcs8: optional fields out of order or repeated');
    last = f.tag;
    if (f.tag === 0xa0) {
      if (!Buffer.from(buf.subarray(f.start, f.end)).equals(OID_SM2)) throw new Sm2KeyError('pkcs8: curve parameters are not SM2');
    } else if (f.tag === 0xa1) {
      const bits = readTlv(buf, f.start, f.end);
      if (bits.tag !== 0x03 || bits.end !== f.end || buf[bits.start] !== 0) throw new Sm2KeyError('pkcs8: bad public key');
      publicKey = buf.subarray(bits.start + 1, bits.end);
    } else throw new Sm2KeyError('pkcs8: unexpected field');
    at = f.end;
  }
  return { d: toBig(buf.subarray(d.start, d.end)), ...(publicKey ? { publicKey } : {}) };
}
