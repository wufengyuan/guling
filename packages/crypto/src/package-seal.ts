// Forensic package sealing (spec 018 AC9; spec 021 AC8). The plaintext header line (newline included) is the additional
// authenticated data; its fields are compared with fixed values by the standalone verifier, which has its own copy.
//   v1 (intl): scrypt N=32768 r=8 p=1 + AES-256-GCM.
//   v2 (sm):   PBKDF2-HMAC-SM3 (100,000 iterations, 32 bytes) as the aead2 key + SM4-CTR / HMAC-SM3; the header `iv` is
//              the aead2 nonce, the body is ct ‖ tag(32).
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { aead2Open, aead2Seal, AEAD2_NONCE } from './aead2.ts';
import { pbkdf2Sm3 } from './sm-primitives.ts';
import type { CryptoSuite } from './suite.ts';

export const PACKAGE_FORMAT = 'guling-forensic-package-v1';
export const PACKAGE_FORMAT_V2 = 'guling-forensic-package-v2';
export const SCRYPT = { N: 32768, r: 8, p: 1 } as const;
/** v2: fixed iteration count (the password is 130 random bits, so the KDF only adds a constant factor). */
export const PBKDF2_SM3_ITER = 100_000;
const MAXMEM = 64 * 1024 * 1024;
/** Browser-generated, shown once (AC8): 26 base32 characters, 130 bits. */
export const PACKAGE_PASSWORD = /^[A-Z2-7]{26}$/;

const deriveKey = (password: string, salt: Buffer) => scryptSync(password, salt, 32, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: MAXMEM });

function sealV2(plaintext: Buffer, password: string): Buffer {
  const salt = randomBytes(16);
  const iv = randomBytes(AEAD2_NONCE);
  // Keys in canonical (sorted) order, as the design fixes the header text.
  const header = Buffer.from(`${JSON.stringify({ cipher: 'sm4-ctr-hmac-sm3', format: PACKAGE_FORMAT_V2, iter: PBKDF2_SM3_ITER, iv: iv.toString('base64'), kdf: 'pbkdf2-sm3', salt: salt.toString('base64') })}\n`, 'utf8');
  const key = pbkdf2Sm3(password, salt, PBKDF2_SM3_ITER, 32);
  try {
    return Buffer.concat([header, aead2Seal(key, header, plaintext, iv).subarray(AEAD2_NONCE)]);
  } finally {
    key.fill(0);
  }
}

/** Seals with the suite's package format (v1 intl, v2 sm). */
export function sealPackage(plaintext: Buffer, password: string, suite?: Pick<CryptoSuite, 'packageFormat'>): Buffer {
  if (!PACKAGE_PASSWORD.test(password)) throw new Error('package password must be 26 base32 characters');
  if (suite?.packageFormat === PACKAGE_FORMAT_V2) return sealV2(plaintext, password);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const header = Buffer.from(`${JSON.stringify({ format: PACKAGE_FORMAT, kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64'), cipher: 'aes-256-gcm', iv: iv.toString('base64') })}\n`, 'utf8');
  const cipher = createCipheriv('aes-256-gcm', deriveKey(password, salt), iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, body, cipher.getAuthTag()]);
}

/** Test helper (the verifier has its own): v1 or v2 by the header; throws on any format or authentication failure. */
export function openPackage(file: Buffer, password: string): Buffer {
  const nl = file.indexOf(0x0a);
  if (nl < 0) throw new Error('no header');
  const header = file.subarray(0, nl + 1);
  const h = JSON.parse(header.toString('utf8')) as Record<string, unknown>;
  const rest = file.subarray(nl + 1);
  if (h.format === PACKAGE_FORMAT_V2) {
    if (h.kdf !== 'pbkdf2-sm3' || h.iter !== PBKDF2_SM3_ITER || h.cipher !== 'sm4-ctr-hmac-sm3') throw new Error('unsupported header');
    const iv = Buffer.from(String(h.iv), 'base64');
    if (iv.length !== AEAD2_NONCE) throw new Error('unsupported header');
    return aead2Open(pbkdf2Sm3(password, Buffer.from(String(h.salt), 'base64'), PBKDF2_SM3_ITER, 32), header, Buffer.concat([iv, rest]));
  }
  if (h.format !== PACKAGE_FORMAT || h.kdf !== 'scrypt' || h.N !== SCRYPT.N || h.r !== SCRYPT.r || h.p !== SCRYPT.p || h.cipher !== 'aes-256-gcm') throw new Error('unsupported header');
  if (rest.length < 16) throw new Error('truncated');
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(password, Buffer.from(String(h.salt), 'base64')), Buffer.from(String(h.iv), 'base64'));
  decipher.setAAD(header);
  decipher.setAuthTag(rest.subarray(rest.length - 16));
  return Buffer.concat([decipher.update(rest.subarray(0, rest.length - 16)), decipher.final()]);
}
