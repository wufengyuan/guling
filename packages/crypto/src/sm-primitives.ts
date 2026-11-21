// SM3, HMAC-SM3, HKDF-SM3, PBKDF2-SM3 and SM4 (spec 021 AC3; GB/T 32905, GB/T 15852.2, GB/T 32907, GB/T 17964): thin
// wrappers over node:crypto (OpenSSL). No constant-time claim for SM4 (design: its timing on this platform is not assessed).
import { createCipheriv, createHash, createHmac, hkdfSync, pbkdf2Sync, type BinaryLike } from 'node:crypto';

export const sm3 = (data: BinaryLike): Buffer => createHash('sm3').update(data).digest();
export const sm3Hex = (data: BinaryLike): string => createHash('sm3').update(data).digest('hex');
export const hmacSm3 = (key: BinaryLike, data: BinaryLike): Buffer => createHmac('sm3', key).update(data).digest();
export const hkdfSm3 = (ikm: Uint8Array, salt: Uint8Array, info: string | Uint8Array, length: number): Buffer => Buffer.from(hkdfSync('sm3', ikm, salt, info, length));
export const pbkdf2Sm3 = (password: BinaryLike, salt: BinaryLike, iterations: number, length: number): Buffer => pbkdf2Sync(password, salt, iterations, length, 'sm3');

/** SM4 in CTR mode (128-bit big-endian counter block): encryption and decryption are the same operation. */
export function sm4Ctr(key: Uint8Array, counterBlock: Uint8Array, data: Uint8Array): Buffer {
  if (key.length !== 16 || counterBlock.length !== 16) throw new RangeError('sm4-ctr: 16-byte key and counter block');
  const c = createCipheriv('sm4-ctr', key, counterBlock);
  return Buffer.concat([c.update(data), c.final()]);
}

/** One SM4 block encryption (known-answer tests and the start-up self-test only). */
export function sm4EncryptBlocks(key: Uint8Array, blocks: Uint8Array, rounds = 1): Buffer {
  const c = createCipheriv('sm4-ecb', key, null).setAutoPadding(false);
  let x = Buffer.from(blocks);
  for (let i = 0; i < rounds; i++) x = c.update(x);
  return x;
}
