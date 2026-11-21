// Envelope-encryption ports (spec 020, ADR-0025). Adapters: packages/db (PgDekStore), packages/secrets (Transit and file
// DekWrapper); registered only in composition roots.
import type { KeyObject } from 'node:crypto';
import { DomainError } from '../errors.ts';

/** DEK series: `columns` (R12 business columns, KEK guling-tenant-<id>) and `handles` (handle mappings, guling-handles-<id>). */
export type DekPurpose = 'columns' | 'handles';
export type DekAlg = 1 | 2;

export interface DekRow {
  purpose: DekPurpose;
  version: number;
  alg: DekAlg;
  wrapped: string;
  kekVersion: number;
  verifiedKekVersion: number | null;
  kcv: Buffer;
  reserved: bigint;
  createdAt: Date;
  notAfter: Date;
  retiredAt: Date | null;
}

export interface DekState {
  /** `tenants.status`; undefined when the tenant is not visible. */
  tenantStatus: string | undefined;
  /** Every version of the series, ascending (versions are few: about one per 80 days). */
  rows: DekRow[];
}

export interface DekStore {
  state(tenantId: string, purpose: DekPurpose): Promise<DekState>;
  /** `dek_insert` in its own committed transaction; the function writes crypto.dek-created itself (N1). False on conflict. */
  insert(tenantId: string, row: { purpose: DekPurpose; version: number; alg: DekAlg; wrapped: string; kekVersion: number; kcv: Buffer }): Promise<boolean>;
  /** `dek_reserve` in its own short transaction; null when the version is retired, expired, over budget or not ours. */
  reserve(tenantId: string, purpose: DekPurpose, version: number, count: number): Promise<bigint | null>;
  markVerified(tenantId: string, purpose: DekPurpose, version: number, kekVersion: number): Promise<boolean>;
}

/** One series' KEK in the secret store (Transit; the file backend for host development). */
export interface DekWrapper {
  readonly purpose: DekPurpose;
  /** A fresh 32-byte DEK, its wrapping (`vault:v<N>:…`) and the KEK version N. */
  generate(tenantId: string): Promise<{ plaintext: Buffer; wrapped: string; kekVersion: number }>;
  /** The DEK as a KeyObject (the decoded buffer is zeroed); throws when the KEK refuses or the result is not 32 bytes. */
  unwrap(tenantId: string, wrapped: string): Promise<KeyObject>;
  /** The KEK's min_decryption_version: below it nothing is encrypted any more (M4). */
  minDecryptionVersion(tenantId: string): Promise<number>;
}

/**
 * Keyed MAC for the instruction audit: intl — Transit hmac with the tenant's columns KEK (HMAC-SHA256, spec 020 AC13);
 * sm — HMAC-SM3 with the tenant's own instruction HMAC key (spec 021 AC9; `alg: 'sm3'`, audited as `hmacSm3`).
 */
/**
 * Spec 021 T024 / review M1 / L1: the domain prefixes of the audit digests computed with the tenant HMAC. Instruction
 * texts (the other caller of the same key) must never start with one, or the instruction audit would be an HMAC oracle.
 */
export const RESERVED_MAC_DOMAINS = ['kernel-input:', 'audit-name:', 'audit-path:', 'audit-comment:', 'audit-reason:'] as const;
export const startsWithReservedMacDomain = (text: string): boolean => RESERVED_MAC_DOMAINS.some((d) => text.startsWith(d));

export interface TenantHmac {
  hmac(tenantId: string, data: Uint8Array): Promise<{ mac: Buffer; kekVersion: number; alg?: 'sha256' | 'sm3' }>;
}

/** Creates the per-tenant KEKs (spec 019 step 13 + spec 020: guling-tenant-<id> and guling-handles-<id>). */
export interface TenantKekCreator {
  createTenantKey(tenantId: string): Promise<void>;
  createHandlesKey(tenantId: string): Promise<void>;
}

/** 503 `crypto-unavailable`: Transit refused / unreachable, or no usable DEK version. */
export function cryptoUnavailable(cause?: unknown): DomainError {
  return new DomainError('unavailable', '加密服务暂不可用，请稍后重试', { publicCode: 'crypto-unavailable', ...(cause === undefined ? {} : { cause }) });
}

/** 500 `crypto-integrity`: authentication, KCV, alg, length or binding failure. Never falls back to plaintext. */
export function cryptoIntegrity(cause?: unknown): DomainError {
  return new DomainError('integrity', '数据完整性校验失败，已告警', { publicCode: 'crypto-integrity', ...(cause === undefined ? {} : { cause }) });
}

export function isCryptoError(error: unknown): error is DomainError {
  return error instanceof DomainError && (error.publicCode === 'crypto-unavailable' || error.publicCode === 'crypto-integrity');
}
