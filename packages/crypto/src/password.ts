// Member password hashes (spec 002 AC5; spec 021 AC11). The stored prefix chooses the algorithm: `scrypt$N$r$p$salt$hash`
// (intl) or `pbkdf2-sm3$<iterations>$salt$hash` (sm, PBKDF2-HMAC-SM3, 600,000 iterations). Unknown prefixes and
// out-of-range parameters verify as false. Under sm the login check equalises KDF work (design "口令"): every attempt
// runs exactly one PBKDF2-SM3 at 600,000 iterations; a stored scrypt hash additionally runs its scrypt.
import { pbkdf2, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import type { CryptoSuite } from './suite.ts';

const N = 32768;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 128 * N * R * 2;
export const PBKDF2_SM3_ITERATIONS = 600_000;
const PBKDF2_MIN = 100_000;
const PBKDF2_MAX = 10_000_000;
const B64URL = /^[A-Za-z0-9_-]+$/;

/** The two KDFs (injectable so the equalisation test can count calls). */
export interface PasswordKdfs {
  scrypt(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer>;
  pbkdf2Sm3(password: string, salt: Buffer, iterations: number): Promise<Buffer>;
}

export const NODE_KDFS: PasswordKdfs = {
  scrypt: (password, salt, n, r, p) =>
    new Promise((resolve, reject) => scryptCb(password.normalize('NFC'), salt, KEYLEN, { N: n, r, p, maxmem: Math.max(MAXMEM, 128 * n * r * 2) }, (err, key) => (err ? reject(err) : resolve(key)))),
  pbkdf2Sm3: (password, salt, iterations) => new Promise((resolve, reject) => pbkdf2(password.normalize('NFC'), salt, iterations, KEYLEN, 'sm3', (err, key) => (err ? reject(err) : resolve(key)))),
};

type PasswordSuite = Pick<CryptoSuite, 'passwordScheme'>;

/** Encoded as `scrypt$N$r$p$<salt>$<hash>` (intl) or `pbkdf2-sm3$600000$<salt>$<hash>` (sm), base64url. */
export async function hashPassword(password: string, suite: PasswordSuite = { passwordScheme: 'scrypt' }, kdfs: PasswordKdfs = NODE_KDFS): Promise<string> {
  const salt = randomBytes(16);
  if (suite.passwordScheme === 'pbkdf2-sm3') {
    const key = await kdfs.pbkdf2Sm3(password, salt, PBKDF2_SM3_ITERATIONS);
    return ['pbkdf2-sm3', PBKDF2_SM3_ITERATIONS, salt.toString('base64url'), key.toString('base64url')].join('$');
  }
  const key = await kdfs.scrypt(password, salt, N, R, P);
  return ['scrypt', N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

function decode(b64: string | undefined): Buffer | undefined {
  if (b64 === undefined || !B64URL.test(b64)) return undefined;
  const b = Buffer.from(b64, 'base64url');
  return b.toString('base64url') === b64 ? b : undefined;
}

type Parsed = { kind: 'scrypt'; n: number; r: number; p: number; salt: Buffer; hash: Buffer } | { kind: 'pbkdf2-sm3'; iterations: number; salt: Buffer; hash: Buffer };
function parse(encoded: string): Parsed | undefined {
  const parts = encoded.split('$');
  if (parts[0] === 'scrypt' && parts.length === 6) {
    const [, n, r, p, salt, hash] = parts;
    const s = decode(salt);
    const h = decode(hash);
    if (s === undefined || h === undefined || h.length !== KEYLEN) return undefined;
    return { kind: 'scrypt', n: Number(n), r: Number(r), p: Number(p), salt: s, hash: h };
  }
  if (parts[0] === 'pbkdf2-sm3' && parts.length === 4) {
    const [, it, salt, hash] = parts;
    if (!/^[1-9][0-9]{0,7}$/.test(it!) || Number(it) < PBKDF2_MIN || Number(it) > PBKDF2_MAX) return undefined;
    const s = decode(salt);
    const h = decode(hash);
    if (s === undefined || s.length < 16 || h === undefined || h.length !== KEYLEN) return undefined;
    return { kind: 'pbkdf2-sm3', iterations: Number(it), salt: s, hash: h };
  }
  return undefined;
}

async function verifyParsed(password: string, p: Parsed, kdfs: PasswordKdfs): Promise<boolean> {
  try {
    const actual = p.kind === 'scrypt' ? await kdfs.scrypt(password, p.salt, p.n, p.r, p.p) : await kdfs.pbkdf2Sm3(password, p.salt, p.iterations);
    return actual.length === p.hash.length && timingSafeEqual(actual, p.hash);
  } catch {
    return false;
  }
}

/**
 * Only the prefix selects the algorithm, and only from the set the suite allows (spec 021 AC5): intl accepts scrypt only
 * (a pbkdf2-sm3 hash can exist only after a switch, so it is refused rather than verified); sm accepts both (scrypt hashes
 * stored before the switch). Malformed encodings, unknown or disallowed prefixes and parameters out of range are false.
 */
export async function verifyPassword(password: string, encoded: string, suite: PasswordSuite = { passwordScheme: 'scrypt' }, kdfs: PasswordKdfs = NODE_KDFS): Promise<boolean> {
  const p = parse(encoded);
  if (p === undefined || !allowedBy(suite, p)) return false;
  return verifyParsed(password, p, kdfs);
}

const allowedBy = (suite: PasswordSuite, p: Parsed): boolean => p.kind === 'scrypt' || suite.passwordScheme === 'pbkdf2-sm3';

/**
 * A valid-looking hash of a random secret. Verifying against it costs the same as a real account, so unknown
 * logins are indistinguishable by timing (spec 002 AC5).
 */
export const DUMMY_PASSWORD_HASH = ['scrypt', N, R, P, randomBytes(16).toString('base64url'), randomBytes(KEYLEN).toString('base64url')].join('$');
/** The sm suite's dummy: PBKDF2-SM3 at the current iteration count. */
export const DUMMY_PASSWORD_HASH_SM = ['pbkdf2-sm3', PBKDF2_SM3_ITERATIONS, randomBytes(16).toString('base64url'), randomBytes(KEYLEN).toString('base64url')].join('$');

/**
 * The login check (spec 021 AC11, design N1). `encoded` undefined = no usable account. intl: one scrypt (the dummy when
 * there is no account). sm: exactly one PBKDF2-SM3 at 600,000 iterations in every case — the stored pbkdf2-sm3 hash, or
 * the dummy (no account, or a stored scrypt hash, whose scrypt runs too and decides the result). The dummy's result is
 * discarded: this is timing only, never a second chance with another algorithm.
 */
export async function checkPassword(suite: PasswordSuite, password: string, encoded: string | undefined, kdfs: PasswordKdfs = NODE_KDFS): Promise<boolean> {
  if (suite.passwordScheme !== 'pbkdf2-sm3') return verifyPassword(password, encoded ?? DUMMY_PASSWORD_HASH, suite, kdfs);
  const p = encoded === undefined ? undefined : parse(encoded);
  if (p?.kind === 'pbkdf2-sm3' && p.iterations === PBKDF2_SM3_ITERATIONS) return verifyParsed(password, p, kdfs);
  const dummy = verifyParsed(password, parse(DUMMY_PASSWORD_HASH_SM)!, kdfs);
  const real = p === undefined ? Promise.resolve(false) : verifyParsed(password, p, kdfs);
  const [ok] = await Promise.all([real, dummy]);
  return encoded !== undefined && ok;
}

/** sm: a stored scrypt hash or fewer iterations than the current count is re-hashed after a successful login. */
export function needsRehash(suite: PasswordSuite, encoded: string): boolean {
  if (suite.passwordScheme !== 'pbkdf2-sm3') return false;
  const p = parse(encoded);
  return p === undefined || p.kind === 'scrypt' || p.iterations < PBKDF2_SM3_ITERATIONS;
}
