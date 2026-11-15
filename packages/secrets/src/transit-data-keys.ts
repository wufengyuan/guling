// Spec 020 (ADR-0025) Transit data keys: one DekWrapper per DEK series — `columns` wraps with guling-tenant-<id>,
// `handles` with guling-handles-<id> — and the tenant HMAC (columns KEK only). Requests go through OpenBaoClient's
// narrow `transitData` (its token, fatal state and error categories). Every failure maps to crypto-unavailable (refused,
// unreachable, timed out) or crypto-integrity (a response that breaks the format); errors and logs never carry a key,
// a wrapping or a MAC. Residual risk (design "明文 DEK"): decoded buffers are zeroed, the base64 strings JavaScript
// received cannot be.
import { createSecretKey, type KeyObject } from 'node:crypto';
import { cryptoIntegrity, cryptoUnavailable, handlesKeyName, tenantKeyName, type DekPurpose, type DekWrapper, type TenantHmac } from '@guling/core';

/** The OpenBao calls the wrappers need (OpenBaoClient.transitData); errors are SecretsUnavailableError categories. */
export interface TransitDataApi {
  transitData(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** `vault:v<N>:<base64>`; N ≤ 6 digits like the signing path. */
export const TRANSIT_WRAPPED = /^vault:v([1-9][0-9]{0,5}):([A-Za-z0-9+/]+={0,2})$/;

/** KEK name of a series; the tenant id must be a lowercase UUID (names come only from authenticated context). */
export function kekName(purpose: DekPurpose, tenantId: string): string {
  if (purpose === 'columns') return tenantKeyName(tenantId);
  if (purpose === 'handles') return handlesKeyName(tenantId);
  throw new Error('unknown DEK series');
}

/** Decodes strict base64 that must be exactly `len` bytes into a fresh (non-pooled) buffer; undefined otherwise. */
export function decodeExact(b64: unknown, len: number): Buffer | undefined {
  if (typeof b64 !== 'string' || !B64.test(b64)) return undefined;
  const decoded = Buffer.from(b64, 'base64');
  try {
    if (decoded.length !== len) return undefined;
    const out = Buffer.alloc(len);
    decoded.copy(out);
    return out;
  } finally {
    decoded.fill(0);
  }
}

async function call(api: TransitDataApi, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    return await api.transitData(method, path, body);
  } catch (error) {
    // 400 / 403 / 404 / 5xx / timeout / network / fatal: refused or unreachable, never retried here.
    throw cryptoUnavailable(error);
  }
}

export class TransitDekWrapper implements DekWrapper {
  readonly purpose: DekPurpose;
  private readonly api: TransitDataApi;
  constructor(api: TransitDataApi, purpose: DekPurpose) {
    if (purpose !== 'columns' && purpose !== 'handles') throw new Error('unknown DEK series');
    this.api = api;
    this.purpose = purpose;
  }

  async generate(tenantId: string): Promise<{ plaintext: Buffer; wrapped: string; kekVersion: number }> {
    const kek = kekName(this.purpose, tenantId);
    const out = await call(this.api, 'POST', `transit/datakey/plaintext/${kek}`, { bits: 256 });
    const plaintext = decodeExact(out.plaintext, 32);
    const wrapped = typeof out.ciphertext === 'string' ? out.ciphertext : '';
    const m = TRANSIT_WRAPPED.exec(wrapped);
    const kekVersion = out.key_version;
    // L10: exactly 32 bytes, and the KEK version is the one the wrapping names.
    if (plaintext === undefined || m === null || typeof kekVersion !== 'number' || Number(m[1]) !== kekVersion) {
      plaintext?.fill(0);
      throw cryptoIntegrity(new Error(`transit datakey (${this.purpose}): malformed response`));
    }
    return { plaintext, wrapped, kekVersion };
  }

  async unwrap(tenantId: string, wrapped: string): Promise<KeyObject> {
    const kek = kekName(this.purpose, tenantId);
    if (typeof wrapped !== 'string' || !TRANSIT_WRAPPED.test(wrapped)) throw cryptoIntegrity(new Error(`transit decrypt (${this.purpose}): malformed wrapping`));
    const out = await call(this.api, 'POST', `transit/decrypt/${kek}`, { ciphertext: wrapped });
    const raw = decodeExact(out.plaintext, 32);
    if (raw === undefined) throw cryptoIntegrity(new Error(`transit decrypt (${this.purpose}): not a 32-byte key`));
    try {
      return createSecretKey(raw);
    } finally {
      raw.fill(0);
    }
  }

  async minDecryptionVersion(tenantId: string): Promise<number> {
    const kek = kekName(this.purpose, tenantId);
    const out = await call(this.api, 'GET', `transit/keys/${kek}`);
    const min = out.min_decryption_version;
    if (out.type !== 'aes256-gcm96' || typeof min !== 'number' || !Number.isInteger(min) || min < 1) throw cryptoIntegrity(new Error(`transit keys (${this.purpose}): malformed metadata`));
    return min;
  }
}

/** Transit hmac with the tenant's columns KEK (sha2-256); the response holds only `hmac`, so N comes from its prefix. */
export class TransitTenantHmac implements TenantHmac {
  private readonly api: TransitDataApi;
  constructor(api: TransitDataApi) {
    this.api = api;
  }

  async hmac(tenantId: string, data: Uint8Array): Promise<{ mac: Buffer; kekVersion: number }> {
    const kek = tenantKeyName(tenantId);
    const out = await call(this.api, 'POST', `transit/hmac/${kek}/sha2-256`, { input: Buffer.from(data).toString('base64') });
    const m = TRANSIT_WRAPPED.exec(typeof out.hmac === 'string' ? out.hmac : '');
    const mac = m ? decodeExact(m[2], 32) : undefined;
    if (!m || mac === undefined) throw cryptoIntegrity(new Error('transit hmac: malformed response'));
    return { mac, kekVersion: Number(m[1]) };
  }
}
