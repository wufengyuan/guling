// Entity handles (spec 012, ADR-0019): deterministic per-tenant HMAC handles. Scheme 1 = HKDF-SHA256 + HMAC-SHA256;
// scheme 2 (spec 021 AC10) = HKDF-SM3 + HMAC-SM3. A tenant's scheme is pinned at its first handle (tenants.handle_scheme)
// and never changes: scheme 1 tenants keep HMAC-SHA256 after a switch (registered exception). The originals are
// encrypted with the handles DEK series (column cipher, spec 020). Node built-ins only.
import { createHmac, hkdfSync } from 'node:crypto';

export const HANDLE_PATTERN = /^h_[a-z2-7]{20}$/;
/** Scheme 1 (the intl suite's); kept for spec 012 call sites — new code uses the tenant's pinned scheme. */
export const HANDLE_SCHEME = 1;
export type HandleScheme = 1 | 2;
const SCHEME_HASH: Record<HandleScheme, 'sha256' | 'sm3'> = { 1: 'sha256', 2: 'sm3' };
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

/** The HMAC key of one tenant (and its scheme). Never leaves the data plane. */
export class TenantHandleKeys {
  private readonly hmacKey: Buffer;
  readonly scheme: HandleScheme;

  constructor(hmacKey: Buffer, scheme: HandleScheme = 1) {
    this.hmacKey = hmacKey;
    this.scheme = scheme;
  }

  /** `h_` + 20 base32 characters (100 bits) of HMAC(namespace \0 id) — SHA-256 (scheme 1) or SM3 (scheme 2). */
  handleOf(namespace: string, id: string): string {
    return `h_${base32(createHmac(SCHEME_HASH[this.scheme], this.hmacKey).update(`${namespace}\0${id}`).digest(), 20)}`;
  }
}

/** Schemes the intl suite accepts (spec 021 AC5): scheme 2 exists only after a switch to sm. */
const INTL_HANDLE_SCHEMES: ReadonlySet<HandleScheme> = new Set<HandleScheme>([1]);

export class HandleKeyring {
  private readonly master: Buffer;
  private readonly schemes: ReadonlySet<HandleScheme>;
  private readonly cache = new Map<string, TenantHandleKeys>();

  /** `schemes`: the schemes the deployment's suite allows (`verifiersFor(suite).handleSchemes`; default intl {1}). */
  constructor(masterKey: Uint8Array, schemes: ReadonlySet<HandleScheme> = INTL_HANDLE_SCHEMES) {
    if (masterKey.length !== 32) throw new Error('handle master key must be 32 bytes');
    this.master = Buffer.from(masterKey);
    this.schemes = schemes;
  }

  /** Whether the suite allows `scheme` (a pinned scheme it does not allow is an integrity failure, never a fallback). */
  allows(scheme: number): scheme is HandleScheme {
    return (scheme === 1 || scheme === 2) && this.schemes.has(scheme);
  }

  /**
   * Identifies the master key (checked against the database at start, one row per scheme) without revealing it:
   * scheme 1 HMAC-SHA256(master, "guling-handle-fingerprint-v1"), scheme 2 HMAC-SM3(master, "guling-handle-fingerprint-v2").
   */
  fingerprint(scheme: HandleScheme = 1): string {
    if (scheme !== 1 && scheme !== 2) throw new Error('unknown handle scheme');
    return createHmac(SCHEME_HASH[scheme], this.master).update(`guling-handle-fingerprint-v${scheme}`).digest('hex');
  }

  forTenant(tenantId: string, scheme: HandleScheme = 1): TenantHandleKeys {
    const id = tenantId.toLowerCase();
    if (!UUID.test(id)) throw new Error('invalid tenant id');
    if (scheme !== 1 && scheme !== 2) throw new Error('unknown handle scheme');
    if (!this.schemes.has(scheme)) throw new Error(`handle scheme ${scheme} is not allowed by the crypto suite`);
    let keys = this.cache.get(`${scheme}:${id}`);
    if (keys === undefined) {
      if (this.cache.size >= CACHE_LIMIT) this.cache.clear();
      keys = new TenantHandleKeys(Buffer.from(hkdfSync(SCHEME_HASH[scheme], this.master, Buffer.from(id), `guling-handle-hmac-v${scheme}:${id}`, 32)), scheme);
      this.cache.set(`${scheme}:${id}`, keys);
    }
    return keys;
  }
}
