// Column-level envelope encryption primitives (spec 020 AC1, ADR-0025; REQ-OPS-004). Pure functions over node:crypto.
//
// Ciphertext: ver(1) ‖ alg(1) ‖ dekVersion(u32 BE) ‖ nonce(12) ‖ ct ‖ tag. ver = 1; alg 1 = AES-256-GCM (tag 16,
// overhead 34); alg 2 = SM4-CTR + HMAC-SM3 (`aead2`, tag 32, overhead 50; spec 021 AC9).
// AAD: header(6) ‖ F("guling-col-v1") ‖ F(tenant) ‖ F(table) ‖ F(column) ‖ F(rowKey), F(s) = u16 BE length ‖ UTF-8.
// The DEK is never used directly: every use derives its own key with HKDF (salt = 32 zero bytes) — HKDF-SHA256 for an
// alg 1 DEK row, HKDF-SM3 for an alg 2 row (the info strings are the same).
//
// The algorithm-specific part sits behind `ColumnAlgorithm` so spec 021's CryptoSuite can register alg 2 without
// touching the format, binding or derivation code paths.
import { createCipheriv, createDecipheriv, createSecretKey, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';
import { aead2Open, aead2Seal } from './aead2.ts';

export const COLUMN_VER = 1;
export type ColumnAlg = 1 | 2;
export const HEADER_LENGTH = 6;
export const NONCE_LENGTH = 12;

export const KCV_INFO = 'guling-dek-v1/kcv';
export const TENANT_COLUMN_INFO = 'guling-col-v1/tenant';
export const HANDLES_INFO = 'guling-handles-v1/seal';
const AAD_LABEL = 'guling-col-v1';
const SALT = Buffer.alloc(32);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[a-z][a-z_]{0,62}$/;

export type ColumnCipherErrorCode = 'malformed' | 'unsupported-version' | 'unsupported-alg' | 'binding' | 'auth-failed';

/** Typed failure; the message never carries key or plaintext bytes. */
export class ColumnCipherError extends Error {
  readonly code: ColumnCipherErrorCode;
  constructor(code: ColumnCipherErrorCode, detail: string) {
    super(`column cipher: ${code} (${detail})`);
    this.code = code;
  }
}

/** What a ciphertext is bound to. `alg` / `dekVersion` are the DEK row's; tenant / table / column / rowKey canonical. */
export interface ColumnBinding {
  alg: ColumnAlg;
  dekVersion: number;
  tenantId: string;
  table: string;
  /** Logical column name (`payload`, never `payload_enc`). */
  column: string;
  /** Lowercase uuid, `<uuid>:<seq>` (decimal, no leading zero) or `<handle>:<namespace>`. */
  rowKey: string;
}

export interface ColumnHeader {
  ver: number;
  alg: ColumnAlg;
  dekVersion: number;
  nonce: Buffer;
  /** ciphertext ‖ tag */
  body: Buffer;
}

/** One column algorithm (alg 1 AES-256-GCM; alg 2 SM4-CTR + HMAC-SM3). */
export interface ColumnAlgorithm {
  readonly alg: ColumnAlg;
  readonly tagLength: number;
  seal(key: KeyObject, nonce: Buffer, aad: Buffer, plaintext: Uint8Array): Buffer;
  /** Throws on authentication failure. */
  open(key: KeyObject, nonce: Buffer, aad: Buffer, body: Buffer): Buffer;
}

const AES_256_GCM: ColumnAlgorithm = {
  alg: 1,
  tagLength: 16,
  seal(key, nonce, aad, plaintext) {
    const c = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    c.setAAD(aad);
    return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
  },
  open(key, nonce, aad, body) {
    const d = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    d.setAAD(aad);
    d.setAuthTag(body.subarray(body.length - 16));
    return Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]);
  },
};

/** alg 2: `aead2` over the derived key's 32 bytes; the header's nonce is aead2's nonce, body = ct ‖ tag(32). */
const SM4_CTR_HMAC_SM3: ColumnAlgorithm = {
  alg: 2,
  tagLength: 32,
  seal(key, nonce, aad, plaintext) {
    const raw = key.export();
    try {
      return aead2Seal(raw, aad, plaintext, nonce).subarray(NONCE_LENGTH);
    } finally {
      raw.fill(0);
    }
  },
  open(key, nonce, aad, body) {
    const raw = key.export();
    try {
      return aead2Open(raw, aad, Buffer.concat([nonce, body]));
    } finally {
      raw.fill(0);
    }
  },
};

const TAG_LENGTH: Record<ColumnAlg, number> = { 1: 16, 2: 32 };
const ALGORITHMS = new Map<ColumnAlg, ColumnAlgorithm>([
  [1, AES_256_GCM],
  [2, SM4_CTR_HMAC_SM3],
]);

/** Fixed overhead of a ciphertext: header + nonce + tag (alg 1: 34, alg 2: 50). */
export function columnOverhead(alg: ColumnAlg): number {
  return HEADER_LENGTH + NONCE_LENGTH + TAG_LENGTH[alg];
}

/** The HKDF `info` of a session-scoped column key. */
export function sessionColumnInfo(sessionId: string): string {
  if (!UUID.test(sessionId)) throw new ColumnCipherError('binding', 'session id must be a lowercase uuid');
  return `guling-col-v1/session/${sessionId}`;
}

/**
 * HKDF(IKM = DEK, salt = 32 zero bytes, info, L = 32) as a KeyObject — SHA-256 for an alg 1 DEK row, SM3 for alg 2;
 * the intermediate buffer is zeroed.
 */
export function deriveKey(dek: KeyObject, info: string, alg: ColumnAlg = 1): KeyObject {
  if (dek.type !== 'secret' || dek.symmetricKeySize !== 32) throw new ColumnCipherError('binding', 'DEK must be a 32-byte secret key');
  if (alg !== 1 && alg !== 2) throw new ColumnCipherError('unsupported-alg', `alg ${String(alg)}`);
  const raw = Buffer.from(hkdfSync(alg === 2 ? 'sm3' : 'sha256', dek, SALT, Buffer.from(info, 'utf8'), 32));
  try {
    return createSecretKey(raw);
  } finally {
    raw.fill(0);
  }
}

/** The full 32-byte key check value (HKDF with `guling-dek-v1/kcv`, by the DEK row's alg). */
export function keyCheckValue(dek: KeyObject, alg: ColumnAlg = 1): Buffer {
  const k = deriveKey(dek, KCV_INFO, alg);
  return k.export();
}

function field(s: string): Buffer {
  const b = Buffer.from(s, 'utf8');
  if (b.length > 0xffff) throw new ColumnCipherError('binding', 'field too long');
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length);
  return Buffer.concat([l, b]);
}

function header(alg: ColumnAlg, dekVersion: number): Buffer {
  const h = Buffer.alloc(HEADER_LENGTH);
  h[0] = COLUMN_VER;
  h[1] = alg;
  h.writeUInt32BE(dekVersion, 2);
  return h;
}

const SEQ = /^(0|[1-9][0-9]{0,18})$/;
function checkRowKey(rowKey: string): void {
  if (rowKey.length === 0 || Buffer.byteLength(rowKey) > 2048) throw new ColumnCipherError('binding', 'row key length');
  const [first, ...rest] = rowKey.split(':');
  if (UUID.test(first!)) {
    // <uuid> or <uuid>:<seq>
    if (rest.length === 0) return;
    if (rest.length === 1 && SEQ.test(rest[0]!)) return;
    throw new ColumnCipherError('binding', 'row key: non-canonical');
  }
  // <handle>:<namespace>: the handle has no ':' and is lowercase base32
  if (/^h_[a-z2-7]{20}$/.test(first!) && rest.length > 0) return;
  throw new ColumnCipherError('binding', 'row key: non-canonical');
}

function checkBinding(b: ColumnBinding): void {
  if (b.alg !== 1 && b.alg !== 2) throw new ColumnCipherError('unsupported-alg', `alg ${String(b.alg)}`);
  if (!Number.isInteger(b.dekVersion) || b.dekVersion < 1 || b.dekVersion > 0xffffffff) throw new ColumnCipherError('binding', 'dek version');
  if (!UUID.test(b.tenantId)) throw new ColumnCipherError('binding', 'tenant id must be a lowercase uuid');
  if (!NAME.test(b.table) || !NAME.test(b.column) || b.column.endsWith('_enc')) throw new ColumnCipherError('binding', 'table / column name');
  checkRowKey(b.rowKey);
}

/** The additional authenticated data for a binding (exported for the known-answer test). */
export function columnAad(b: ColumnBinding): Buffer {
  checkBinding(b);
  return Buffer.concat([header(b.alg, b.dekVersion), field(AAD_LABEL), field(b.tenantId), field(b.table), field(b.column), field(b.rowKey)]);
}

function algorithm(alg: ColumnAlg): ColumnAlgorithm {
  const a = ALGORITHMS.get(alg);
  if (a === undefined) throw new ColumnCipherError('unsupported-alg', `alg ${alg}`);
  return a;
}

/** Parses the header; checks ver, a known alg and the minimum length for that alg. */
export function parseColumnHeader(bytes: Uint8Array): ColumnHeader {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < HEADER_LENGTH) throw new ColumnCipherError('malformed', 'too short');
  if (buf[0] !== COLUMN_VER) throw new ColumnCipherError('unsupported-version', `ver ${buf[0]}`);
  const alg = buf[1];
  if (alg !== 1 && alg !== 2) throw new ColumnCipherError('unsupported-alg', `alg ${alg}`);
  if (buf.length < columnOverhead(alg)) throw new ColumnCipherError('malformed', 'too short');
  const dekVersion = buf.readUInt32BE(2);
  if (dekVersion < 1) throw new ColumnCipherError('malformed', 'dek version 0');
  return { ver: COLUMN_VER, alg, dekVersion, nonce: buf.subarray(HEADER_LENGTH, HEADER_LENGTH + NONCE_LENGTH), body: buf.subarray(HEADER_LENGTH + NONCE_LENGTH) };
}

/**
 * Deterministic-nonce variant for the known-answer vectors only. Never call with a reused nonce: production code goes
 * through `sealColumn`, which draws 12 fresh CSPRNG bytes each time.
 */
export function sealColumnWithNonce(key: KeyObject, b: ColumnBinding, plaintext: Uint8Array, nonce: Buffer): Buffer {
  const a = algorithm(b.alg);
  const aad = columnAad(b);
  if (nonce.length !== NONCE_LENGTH) throw new ColumnCipherError('binding', 'nonce length');
  return Buffer.concat([header(b.alg, b.dekVersion), nonce, a.seal(key, nonce, aad, plaintext)]);
}

/** Encrypts one column value under a derived key. */
export function sealColumn(key: KeyObject, b: ColumnBinding, plaintext: Uint8Array): Buffer {
  return sealColumnWithNonce(key, b, plaintext, randomBytes(NONCE_LENGTH));
}

/**
 * Decrypts; `b.alg` / `b.dekVersion` are the DEK row's and must equal the header's (else `binding`), then the length,
 * alg support and the authentication tag are checked.
 */
export function openColumn(key: KeyObject, b: ColumnBinding, bytes: Uint8Array): Buffer {
  const h = parseColumnHeader(bytes);
  if (h.alg !== b.alg || h.dekVersion !== b.dekVersion) throw new ColumnCipherError('binding', 'header does not match the DEK row');
  const a = algorithm(h.alg);
  const aad = columnAad(b);
  try {
    return a.open(key, h.nonce, aad, h.body);
  } catch {
    throw new ColumnCipherError('auth-failed', 'authentication failed');
  }
}
