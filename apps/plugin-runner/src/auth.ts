// Shared-key bearer authentication for the control API and the supervisor API (constant-time comparison).
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const digest = (value: Buffer) => createHash('sha256').update(value).digest();

/** True only when the request carries `Authorization: Bearer <key>` exactly. */
export function bearerMatches(req: Pick<IncomingMessage, 'headers'>, key: Buffer): boolean {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  // Hashing first makes the comparison length-independent; timingSafeEqual then compares fixed-size digests.
  return timingSafeEqual(digest(Buffer.from(header.slice(7), 'utf8')), digest(key));
}
