// Forensic package sealing (spec 018 AC9): fixed scrypt parameters + AES-256-GCM; the plaintext header line is the
// additional authenticated data. The standalone verifier has its own copy of `openPackage`.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

export const PACKAGE_FORMAT = 'guling-forensic-package-v1';
export const SCRYPT = { N: 32768, r: 8, p: 1 } as const;
const MAXMEM = 64 * 1024 * 1024;
/** Browser-generated, shown once (AC8): 26 base32 characters, 130 bits. */
export const PACKAGE_PASSWORD = /^[A-Z2-7]{26}$/;

const deriveKey = (password: string, salt: Buffer) => scryptSync(password, salt, 32, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: MAXMEM });

export function sealPackage(plaintext: Buffer, password: string): Buffer {
  if (!PACKAGE_PASSWORD.test(password)) throw new Error('package password must be 26 base32 characters');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const header = Buffer.from(`${JSON.stringify({ format: PACKAGE_FORMAT, kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64'), cipher: 'aes-256-gcm', iv: iv.toString('base64') })}\n`, 'utf8');
  const cipher = createCipheriv('aes-256-gcm', deriveKey(password, salt), iv);
  cipher.setAAD(header);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, body, cipher.getAuthTag()]);
}

/** Test helper (the verifier has its own): throws on any format or authentication failure. */
export function openPackage(file: Buffer, password: string): Buffer {
  const nl = file.indexOf(0x0a);
  if (nl < 0) throw new Error('no header');
  const header = file.subarray(0, nl + 1);
  const h = JSON.parse(header.toString('utf8')) as Record<string, unknown>;
  if (h.format !== PACKAGE_FORMAT || h.kdf !== 'scrypt' || h.N !== SCRYPT.N || h.r !== SCRYPT.r || h.p !== SCRYPT.p || h.cipher !== 'aes-256-gcm') throw new Error('unsupported header');
  const rest = file.subarray(nl + 1);
  if (rest.length < 16) throw new Error('truncated');
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(password, Buffer.from(String(h.salt), 'base64')), Buffer.from(String(h.iv), 'base64'));
  decipher.setAAD(header);
  decipher.setAuthTag(rest.subarray(rest.length - 16));
  return Buffer.concat([decipher.update(rest.subarray(0, rest.length - 16)), decipher.final()]);
}
