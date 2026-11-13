import { createHash, randomBytes } from 'node:crypto';

/** `<prefix>_<43 base64url chars>` = 256 bits of randomness. */
export function randomToken(prefix: string, bytes = 32): string {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
