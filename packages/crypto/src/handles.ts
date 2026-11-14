// Entity handles (spec 012, ADR-0019): deterministic per-tenant HMAC handles and AES-256-GCM sealed originals.
// Scheme 1 = HKDF-SHA256 + HMAC-SHA256 + AES-256-GCM. Node built-ins only.
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export const HANDLE_PATTERN = /^h_[a-z2-7]{20}$/;
export const HANDLE_SCHEME = 1;
const FORMAT = 1;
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

/** The keys of one tenant. Never leaves the data plane. */
export class TenantHandleKeys {
  private readonly tenantId: string;
  private readonly hmacKey: Buffer;
  private readonly encKey: Buffer;

  constructor(tenantId: string, hmacKey: Buffer, encKey: Buffer) {
    this.tenantId = tenantId;
    this.hmacKey = hmacKey;
    this.encKey = encKey;
  }

  /** `h_` + 20 base32 characters (100 bits) of HMAC(namespace \0 id). */
  handleOf(namespace: string, id: string): string {
    return `h_${base32(createHmac('sha256', this.hmacKey).update(`${namespace}\0${id}`).digest(), 20)}`;
  }

  private aad(handle: string, namespace: string): Buffer {
    return Buffer.concat([Buffer.from([FORMAT, HANDLE_SCHEME]), Buffer.from(`${this.tenantId}\0${handle}\0${namespace}`)]);
  }

  /** format(1) ‖ nonce(12) ‖ tag(16) ‖ ciphertext; bound to tenant, handle and namespace. */
  seal(handle: string, namespace: string, id: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encKey, nonce);
    cipher.setAAD(this.aad(handle, namespace));
    const body = Buffer.concat([cipher.update(id, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([FORMAT]), nonce, cipher.getAuthTag(), body]);
  }

  /** Throws on any mismatch (format, tag, tenant, handle, namespace). */
  open(handle: string, namespace: string, sealed: Uint8Array): string {
    const buf = Buffer.from(sealed);
    if (buf.length < 29 || buf[0] !== FORMAT) throw new Error('sealed handle: bad format');
    const decipher = createDecipheriv('aes-256-gcm', this.encKey, buf.subarray(1, 13));
    decipher.setAAD(this.aad(handle, namespace));
    decipher.setAuthTag(buf.subarray(13, 29));
    return Buffer.concat([decipher.update(buf.subarray(29)), decipher.final()]).toString('utf8');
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
      const derive = (use: string) => Buffer.from(hkdfSync('sha256', this.master, Buffer.from(id), `guling-handle-${use}-v1:${id}`, 32));
      keys = new TenantHandleKeys(id, derive('hmac'), derive('enc'));
      this.cache.set(id, keys);
    }
    return keys;
  }
}
