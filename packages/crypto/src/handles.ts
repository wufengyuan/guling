// Entity handles (spec 012, ADR-0019): deterministic per-tenant HMAC handles. Scheme 1 = HKDF-SHA256 + HMAC-SHA256.
// Since spec 020 the originals are encrypted with the handles DEK series (column cipher); the old AES-256-GCM sealing
// lives only in legacy-handles.ts, used by the one-off data-plane backfill subcommand. Node built-ins only.
import { createHmac, hkdfSync } from 'node:crypto';

export const HANDLE_PATTERN = /^h_[a-z2-7]{20}$/;
export const HANDLE_SCHEME = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const CACHE_LIMIT = 1000;

function base32(bytes: Buffer, chars: number): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < chars) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= chars) break;
  }
  return out;
}

/** The HMAC key of one tenant. Never leaves the data plane. */
export class TenantHandleKeys {
  private readonly hmacKey: Buffer;

  constructor(hmacKey: Buffer) {
    this.hmacKey = hmacKey;
  }

  /** `h_` + 20 base32 characters (100 bits) of HMAC(namespace \0 id). */
  handleOf(namespace: string, id: string): string {
    return `h_${base32(createHmac('sha256', this.hmacKey).update(`${namespace}\0${id}`).digest(), 20)}`;
  }
}

export class HandleKeyring {
  private readonly master: Buffer;
  private readonly cache = new Map<string, TenantHandleKeys>();

  constructor(masterKey: Uint8Array) {
    if (masterKey.length !== 32) throw new Error('handle master key must be 32 bytes');
    this.master = Buffer.from(masterKey);
  }

  /** Identifies the master key (checked against the database at start) without revealing it. */
  fingerprint(): string {
    return createHmac('sha256', this.master).update('guling-handle-fingerprint-v1').digest('hex');
  }

  forTenant(tenantId: string): TenantHandleKeys {
    const id = tenantId.toLowerCase();
    if (!UUID.test(id)) throw new Error('invalid tenant id');
    let keys = this.cache.get(id);
    if (keys === undefined) {
      if (this.cache.size >= CACHE_LIMIT) this.cache.clear();
      keys = new TenantHandleKeys(Buffer.from(hkdfSync('sha256', this.master, Buffer.from(id), `guling-handle-hmac-v1:${id}`, 32)));
      this.cache.set(id, keys);
    }
    return keys;
  }
}
