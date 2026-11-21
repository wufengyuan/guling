// CryptoProvider port (spec 021 "列加密、KeyWrapper 与 CryptoProvider", ADR-0026; REQ-OPS-004): where the sm suite's
// keys live — the software provider (`SoftSmProvider`, packages/secrets: KV v2 entries) or a cipher machine behind an
// out-of-process proxy (adapters: a later step; `FakeHsmProvider` in the tests). Business code never sees key bytes of a
// KEK, an instruction HMAC key or an SM2 private key; DEKs leave `unwrap` only as plaintext for the keyring.
//
// Wrapping (soft and fake): aead2(ikm = HKDF-SM3(KEK, 0^32, "guling-kek-sm/wrap-v1", 32), aad, dek), text
// `<prefix>v<N>:<base64(nonce ‖ ct ‖ tag)>`; aad = F("guling-dek-wrap-v1") ‖ F(tenant id) ‖ F(purpose).
import { aead2Open, aead2Seal } from './aead2.ts';
import { hkdfSm3 } from './sm-primitives.ts';
import type { Sm2PublicKey } from './sm2.ts';

/** The SM2 keys a provider signs with (service tokens are signed in-process from their PEM, not through the port). */
export type Sm2KeyRef = 'model-token' | 'checkpoint';
export type KekPurpose = 'columns' | 'handles';
export interface KekRef {
  readonly tenantId: string;
  readonly purpose: KekPurpose;
}

export interface CryptoProvider {
  /** 'soft' or the adapter's name (start-up log, GET /api/admin/crypto for platform admins). */
  readonly name: string;
  /** Signs with the current version of the key; r ‖ s (64 bytes). */
  sm2Sign(keyRef: Sm2KeyRef, id: Uint8Array, message: Uint8Array): Promise<{ version: number; signature: Buffer }>;
  /** Every version's public key that may still verify. */
  sm2PublicKeys(keyRef: Sm2KeyRef): Promise<Map<number, Sm2PublicKey>>;
  /** Wraps a 32-byte DEK with the current KEK version (created on first use by the principal that owns the series). */
  wrap(kek: KekRef, aad: Uint8Array, dek: Uint8Array): Promise<{ kekVersion: number; wrapped: string }>;
  /** Unwraps; a version below the minimum, a destroyed version or a failed authentication throws. */
  unwrap(kek: KekRef, aad: Uint8Array, wrapped: string): Promise<Buffer>;
  /** The lowest KEK version that still unwraps (state.minDecryptionVersion); spec 021 deviation: added to the port. */
  minKekVersion(kek: KekRef): Promise<number>;
  /** HMAC-SM3 with the tenant's instruction HMAC key (its own key, never the columns KEK; server only). */
  instructionHmac(tenantId: string, data: Uint8Array): Promise<{ keyVersion: number; mac: Buffer }>;
  /** Create-only: version 1 and the state of the series (`columns` also creates the instruction HMAC key). Idempotent. */
  createTenantKeys(tenantId: string, purpose: KekPurpose): Promise<void>;
}

export type ProviderErrorCode = 'unavailable' | 'integrity';
/** Typed failure of a provider: `unavailable` (key missing, destroyed, refused, below the minimum) or `integrity`. */
export class ProviderError extends Error {
  override name = 'ProviderError';
  readonly code: ProviderErrorCode;
  constructor(code: ProviderErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function checkKekRef(kek: KekRef): void {
  if (!UUID.test(kek.tenantId) || (kek.purpose !== 'columns' && kek.purpose !== 'handles')) throw new ProviderError('integrity', 'provider: invalid key reference');
}

function field(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length);
  return Buffer.concat([l, b]);
}
/** aad of a DEK wrapping: binds the tenant and the series (a wrapping pasted into another tenant or series fails). */
export function dekWrapAad(tenantId: string, purpose: KekPurpose): Buffer {
  checkKekRef({ tenantId, purpose });
  return Buffer.concat([field('guling-dek-wrap-v1'), field(tenantId), field(purpose)]);
}

const WRAP_INFO = 'guling-kek-sm/wrap-v1';
const ZERO = Buffer.alloc(32);
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** `smkek:v<N>:<base64>` (software) or `hsm:<adapter>:v<N>:<base64>` (cipher machine); the version and the blob. */
export function parseWrapped(prefix: string, wrapped: string): { version: number; blob: Buffer } {
  const m = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}v([1-9][0-9]{0,8}):([A-Za-z0-9+/]+={0,2})$`).exec(wrapped);
  if (m === null || !B64.test(m[2]!)) throw new ProviderError('integrity', 'provider: malformed wrapping');
  const blob = Buffer.from(m[2]!, 'base64');
  if (blob.toString('base64') !== m[2]) throw new ProviderError('integrity', 'provider: non-canonical wrapping');
  return { version: Number(m[1]), blob };
}

/** Wraps with a 16- or 32-byte KEK (the software KEK is 16 bytes: an SM4 key); the subkey is zeroed after use. */
export function kekWrap(kek: Uint8Array, prefix: string, version: number, aad: Uint8Array, dek: Uint8Array): string {
  if (dek.length !== 32) throw new ProviderError('integrity', 'provider: a DEK is 32 bytes');
  const k = hkdfSm3(kek, ZERO, WRAP_INFO, 32);
  try {
    return `${prefix}v${version}:${aead2Seal(k, aad, dek).toString('base64')}`;
  } finally {
    k.fill(0);
  }
}

export function kekUnwrap(kek: Uint8Array, aad: Uint8Array, blob: Uint8Array): Buffer {
  const k = hkdfSm3(kek, ZERO, WRAP_INFO, 32);
  let dek: Buffer;
  try {
    dek = aead2Open(k, aad, blob);
  } catch {
    throw new ProviderError('integrity', 'provider: unwrap failed');
  } finally {
    k.fill(0);
  }
  if (dek.length !== 32) {
    dek.fill(0);
    throw new ProviderError('integrity', 'provider: not a 32-byte DEK');
  }
  return dek;
}
