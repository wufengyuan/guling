// Standalone offline verifier for audit forensic packages (spec 018 AC9, design "校验工具").
//
//   node verify.ts <package> --password-file <file> --trust <fingerprint>[,<fingerprint>…] [--archive-dir <dir>] [--json]
//
// Self-contained on purpose: one file, `node:` built-ins only (a dependency-cruiser rule enforces it), so it can be copied
// alone to a machine without the Guling repository. The hash rules below are copies of packages/core/src/audit.ts and
// packages/core/src/archive/checkpoint.ts; tools/forensics/test/kat.json keeps them in step.
//
// Exit codes (priority 2 > 3 > 1 > 4 > 0): 0 all checks pass; 1 inconsistency or a `broken` checkpoint in the range;
// 2 cannot decrypt, malformed, or unsupported runtime; 3 a checkpoint key is not trusted; 4 passes but holds unsigned rows.
import { createDecipheriv, createHash, createPublicKey, scryptSync, verify as verifySignature, type KeyObject } from 'node:crypto';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

export const EXIT_OK = 0;
export const EXIT_INCONSISTENT = 1;
export const EXIT_FORMAT = 2;
export const EXIT_UNTRUSTED = 3;
export const EXIT_UNSIGNED = 4;

const PACKAGE_FORMAT = 'guling-forensic-package-v1';
const MANIFEST_FORMAT = 'guling-forensic-v1';
const SCRYPT = { N: 32768, r: 8, p: 1 } as const;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const MAX_HEADER = 4096;
const MAX_LINE = 1024 * 1024;
const MAX_RECORDS = 5_000_000;
const MAX_PASSWORD_FILE = 4096;
const MAX_ARCHIVE_FILE = 17 * 1024 * 1024;
const LATE_MS = 26 * 3_600_000;
const MIN_NODE_MAJOR = 24;

export const GENESIS_HASH = '0'.repeat(64);
const CHECKPOINT_KIND = 'guling-audit-checkpoint';
const MAX_CHECKPOINT_BODY = 64 * 1024;
const MAX_ANOMALIES = 500;
const SESSEV_V1 = 'guling-sessev-v1';
const SESSEV_V2 = 'guling-sessev-v2';
const SESSEV_LEAF_V1 = 'guling-sessev-leaf-v1';
const SESSEV_ROOT_V1 = 'guling-sessev-root-v1';

const HEX64 = /^[0-9a-f]{64}$/;
const KID = /^[0-9a-f]{16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,18})$/;
const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ISO_ANY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64URL_SIG = /^[A-Za-z0-9_-]{86}$/;

/** Malformed input, failed decryption or unsupported runtime: exit code 2. */
export class FormatError extends Error {}

// ---------------------------------------------------------------------------------------------------------------------
// Hash rules (copies of packages/core; see the known-answer vectors)

const sha256hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Deterministic JSON (keys sorted at every level, no whitespace). Copy of core `canonicalJson`. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface AuditRow {
  seq: number;
  atMicros: string;
  type: string;
  actor: string;
  target: string;
  payload: string;
  alg: string;
  prevHash: string;
  hash: string;
}

/** Audit hash input v1 (spec 005; copy of core `auditHash`). */
export function auditHash(tenantId: string, row: Omit<AuditRow, 'hash'>): string {
  return sha256hex(['guling-audit-v1', row.alg, tenantId, String(row.seq), row.atMicros, row.type, row.actor, row.target, row.payload, row.prevHash].join('\n'));
}

/** Legacy rows: `payload::text`; encrypted rows (spec 020): the stored ciphertext as standard base64. */
export interface SessionEventRow {
  seq: string;
  atMicros: string;
  type: string;
  payloadText?: string | null;
  payloadB64?: string | null;
}

/** v2 over the ciphertext when the row is encrypted, v1 otherwise (copy of core `sessionEventHash`). */
export function sessionEventHash(tenantId: string, sessionId: string, row: SessionEventRow): string {
  if (row.payloadB64 !== undefined && row.payloadB64 !== null) {
    if (!BASE64.test(row.payloadB64)) throw new Error('payloadB64 is not standard base64');
    return sha256hex(canonicalJson([SESSEV_V2, tenantId.toLowerCase(), sessionId.toLowerCase(), row.seq, row.atMicros, row.type, row.payloadB64]));
  }
  if (typeof row.payloadText !== 'string') throw new Error('session event row without payload');
  return sha256hex(canonicalJson([SESSEV_V1, tenantId.toLowerCase(), sessionId.toLowerCase(), row.seq, row.atMicros, row.type, row.payloadText]));
}

export function segmentHash(rowHashes: readonly string[]): string {
  return sha256hex(rowHashes.join('\n'));
}

export function leafHash(tenantId: string, sessionId: string, from: number, to: number, segment: string): string {
  return sha256hex(canonicalJson([SESSEV_LEAF_V1, tenantId.toLowerCase(), sessionId.toLowerCase(), String(from), String(to), segment]));
}

const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

export function eventsRoot(leaves: readonly string[]): string {
  return sha256hex(`${SESSEV_ROOT_V1}\n${leaves.toSorted(byteOrder).join('\n')}`);
}

export const checkpointHash = (body: string) => sha256hex(Buffer.from(body, 'utf8'));

// ---------------------------------------------------------------------------------------------------------------------
// Checkpoint body (strict parse, same effect as core `parseCheckpointBody`)

export interface CheckpointBreak {
  detectedAt: number;
  auditSeq: number;
  reason: string;
  /** DEK breaks (v2). */
  dekPurpose?: 'columns' | 'handles';
  dekVersion?: number;
}

export interface AckRef {
  ackId: string;
  kind: 'chain' | 'session' | 'archive' | 'dek';
  checkpointSeq?: number;
  sessionId?: string;
  rebaseSeq?: number;
  rebaseHead?: string;
  watermark?: number;
  dekPurpose?: 'columns' | 'handles';
  dekVersion?: number;
  alg?: 1 | 2 | null;
  kcv?: string | null;
  hash: string;
}

export interface DekKeyRecord {
  alg: 1 | 2;
  kcv: string;
  purpose: 'columns' | 'handles';
  version: number;
}

export interface ResolvedBreak {
  dekPurpose: 'columns' | 'handles';
  dekVersion: number;
  detectedAt: number;
  how: 'restored' | 'ack';
  reason: string;
  ackId?: string;
}

export interface CheckpointHistory {
  breaks: number;
  acks: number;
  lastAckCheckpoint: number | null;
}

export interface CheckpointBody {
  v: 1 | 2;
  kind: string;
  tenantId: string;
  seq: number;
  cutoff: string;
  createdAt: string;
  prevHash: string;
  audit: { alg: 'sha256'; seq: number; head: string };
  sessionEvents: { alg: 'sha256'; leaves: number; rows: number; root: string; anomalies: { sessionId: string; reason: string; seq: number }[] };
  status: 'ok' | 'broken';
  breaks: CheckpointBreak[];
  acks: AckRef[];
  history: CheckpointHistory;
  keys?: DekKeyRecord[];
  resolved?: ResolvedBreak[];
  sig: { alg: 'Ed25519'; kid: string };
}

const BREAK_REASONS = ['head-mismatch', 'chain-mismatch', 'gap', 'signature', 'too-many-anomalies'];
const DEK_BREAK_REASONS = ['dek-mismatch', 'dek-missing', 'dek-gap', 'dek-unaudited'];
const isPurpose = (v: unknown): v is 'columns' | 'handles' => v === 'columns' || v === 'handles';
const dekKey = (x: { dekPurpose?: string; dekVersion?: number; reason: string }) => `${x.dekPurpose}:${x.dekVersion}:${x.reason}`;
const keyOrder = (a: { purpose: string; version: number }, b: { purpose: string; version: number }) => (a.purpose === b.purpose ? a.version - b.version : a.purpose < b.purpose ? -1 : 1);
const isInt = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const isObject = (o: unknown): o is Record<string, unknown> => o !== null && typeof o === 'object' && !Array.isArray(o);
const keysExactly = (o: unknown, required: string[], optional: string[] = []): o is Record<string, unknown> => {
  if (!isObject(o)) return false;
  const keys = Object.keys(o);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
};
const isHex64 = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

function validAck(a: unknown, v: number): boolean {
  if (!keysExactly(a, ['ackId', 'kind', 'hash'], ['checkpointSeq', 'sessionId', 'rebaseSeq', 'rebaseHead', 'watermark', 'dekPurpose', 'dekVersion', 'alg', 'kcv'])) return false;
  if (!isUuid(a.ackId) || !isHex64(a.hash)) return false;
  if (a.kind === 'dek') {
    return v >= 2 && keysExactly(a, ['ackId', 'kind', 'hash', 'dekPurpose', 'dekVersion', 'alg', 'kcv']) && isPurpose(a.dekPurpose) && isInt(a.dekVersion, 1) && ((a.alg === null && a.kcv === null) || ((a.alg === 1 || a.alg === 2) && isHex64(a.kcv)));
  }
  if (a.dekPurpose !== undefined || a.dekVersion !== undefined || a.alg !== undefined || a.kcv !== undefined) return false;
  if (a.kind === 'chain') return isInt(a.checkpointSeq, 1) && isInt(a.rebaseSeq) && isHex64(a.rebaseHead) && a.sessionId === undefined && a.watermark === undefined;
  if (a.kind === 'session') return isUuid(a.sessionId) && isInt(a.watermark) && a.checkpointSeq === undefined && a.rebaseSeq === undefined && a.rebaseHead === undefined;
  if (a.kind === 'archive') return isInt(a.checkpointSeq, 1) && a.sessionId === undefined && a.rebaseSeq === undefined && a.rebaseHead === undefined && a.watermark === undefined;
  return false;
}

/** Known fields only, exact types, canonical text. Returns undefined for anything else. */
export function parseCheckpointBody(text: string): CheckpointBody | undefined {
  if (Buffer.byteLength(text, 'utf8') > MAX_CHECKPOINT_BODY) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (canonicalJson(raw) !== text) return undefined;
  const top = ['v', 'kind', 'tenantId', 'seq', 'cutoff', 'createdAt', 'prevHash', 'audit', 'sessionEvents', 'status', 'breaks', 'acks', 'history', 'sig'];
  if (!isObject(raw)) return undefined;
  const v = raw.v;
  if (v !== 1 && v !== 2) return undefined;
  if (!keysExactly(raw, v === 2 ? [...top, 'keys', 'resolved'] : top)) return undefined;
  const b = raw;
  if (b.kind !== CHECKPOINT_KIND) return undefined;
  if (!isUuid(b.tenantId) || !isInt(b.seq, 1)) return undefined;
  if (typeof b.cutoff !== 'string' || !ISO_MS.test(b.cutoff) || typeof b.createdAt !== 'string' || !ISO_MS.test(b.createdAt)) return undefined;
  if (!isHex64(b.prevHash)) return undefined;
  const audit = b.audit;
  if (!keysExactly(audit, ['alg', 'seq', 'head']) || audit.alg !== 'sha256' || !isInt(audit.seq) || !isHex64(audit.head)) return undefined;
  const ev = b.sessionEvents;
  if (!keysExactly(ev, ['alg', 'leaves', 'rows', 'root', 'anomalies']) || ev.alg !== 'sha256' || !isInt(ev.leaves) || !isInt(ev.rows) || !isHex64(ev.root)) return undefined;
  if (!Array.isArray(ev.anomalies) || ev.anomalies.length > MAX_ANOMALIES) return undefined;
  for (const a of ev.anomalies) {
    if (!keysExactly(a, ['sessionId', 'reason', 'seq']) || !isUuid(a.sessionId) || (a.reason !== 'session-stale' && a.reason !== 'session-gap') || !isInt(a.seq, 1)) return undefined;
  }
  if (b.status !== 'ok' && b.status !== 'broken') return undefined;
  if (!Array.isArray(b.breaks)) return undefined;
  for (const x of b.breaks) {
    if (keysExactly(x, ['detectedAt', 'auditSeq', 'reason'])) {
      if (!isInt(x.detectedAt, 1) || !isInt(x.auditSeq) || !BREAK_REASONS.includes(x.reason as string)) return undefined;
    } else if (v === 2 && keysExactly(x, ['detectedAt', 'auditSeq', 'dekPurpose', 'dekVersion', 'reason'])) {
      if (!isInt(x.detectedAt, 1) || !isInt(x.auditSeq) || !isPurpose(x.dekPurpose) || !isInt(x.dekVersion, 1) || !DEK_BREAK_REASONS.includes(x.reason as string)) return undefined;
    } else return undefined;
  }
  if ((b.status === 'broken') !== (b.breaks.length > 0)) return undefined;
  if (!Array.isArray(b.acks) || !b.acks.every((a) => validAck(a, v))) return undefined;
  if (v === 2) {
    if (!Array.isArray(b.keys) || !Array.isArray(b.resolved)) return undefined;
    let lastKey: DekKeyRecord | undefined;
    for (const k of b.keys) {
      if (!keysExactly(k, ['alg', 'kcv', 'purpose', 'version']) || (k.alg !== 1 && k.alg !== 2) || !isHex64(k.kcv) || !isPurpose(k.purpose) || !isInt(k.version, 1)) return undefined;
      const rec = k as unknown as DekKeyRecord;
      if (lastKey !== undefined && keyOrder(lastKey, rec) >= 0) return undefined;
      lastKey = rec;
    }
    for (const r of b.resolved) {
      const ack = keysExactly(r, ['dekPurpose', 'dekVersion', 'detectedAt', 'how', 'reason', 'ackId']);
      if (!ack && !keysExactly(r, ['dekPurpose', 'dekVersion', 'detectedAt', 'how', 'reason'])) return undefined;
      const rr = r as Record<string, unknown>;
      if (!isPurpose(rr.dekPurpose) || !isInt(rr.dekVersion, 1) || !isInt(rr.detectedAt, 1) || !DEK_BREAK_REASONS.includes(rr.reason as string)) return undefined;
      if (ack ? rr.how !== 'ack' || !isUuid(rr.ackId) : rr.how !== 'restored' || (rr.reason !== 'dek-mismatch' && rr.reason !== 'dek-missing')) return undefined;
    }
  }
  const h = b.history;
  if (!keysExactly(h, ['breaks', 'acks', 'lastAckCheckpoint']) || !isInt(h.breaks) || !isInt(h.acks) || !(h.lastAckCheckpoint === null || isInt(h.lastAckCheckpoint, 1))) return undefined;
  const sig = b.sig;
  if (!keysExactly(sig, ['alg', 'kid']) || sig.alg !== 'Ed25519' || typeof sig.kid !== 'string' || !KID.test(sig.kid)) return undefined;
  return raw as unknown as CheckpointBody;
}

// ---------------------------------------------------------------------------------------------------------------------
// Runtime and package decryption

/** Node major version ≥ 24 (`process.versions.node`). */
export function checkNodeVersion(version: string): boolean {
  const m = /^v?(\d+)\./.exec(version);
  return m !== null && Number(m[1]) >= MIN_NODE_MAJOR;
}

function strictBase64(value: unknown, bytes: number): Buffer | undefined {
  if (typeof value !== 'string' || !BASE64.test(value)) return undefined;
  const buf = Buffer.from(value, 'base64');
  return buf.length === bytes && buf.toString('base64') === value ? buf : undefined;
}

/** Reads the plaintext header, checks the fixed parameters, derives the key and decrypts. Throws FormatError. */
export function openPackage(file: Buffer, password: string): Buffer {
  const nl = file.subarray(0, MAX_HEADER).indexOf(0x0a);
  if (nl < 0) throw new FormatError('包头缺失或超过 4 KiB：不是取证包文件');
  const header = file.subarray(0, nl + 1);
  let h: unknown;
  try {
    h = JSON.parse(header.subarray(0, nl).toString('utf8'));
  } catch {
    throw new FormatError('包头不是 JSON：不是取证包文件');
  }
  if (!keysExactly(h, ['format', 'kdf', 'N', 'r', 'p', 'salt', 'cipher', 'iv'])) throw new FormatError('包头字段不符');
  if (h.format !== PACKAGE_FORMAT) throw new FormatError(`包格式不受支持：${String(h.format)}`);
  if (h.kdf !== 'scrypt' || h.N !== SCRYPT.N || h.r !== SCRYPT.r || h.p !== SCRYPT.p) throw new FormatError('包头的密钥派生参数不是固定值（scrypt N=32768 r=8 p=1）');
  if (h.cipher !== 'aes-256-gcm') throw new FormatError('包头的加密算法不是 aes-256-gcm');
  const salt = strictBase64(h.salt, 16);
  const iv = strictBase64(h.iv, 12);
  if (salt === undefined || iv === undefined) throw new FormatError('包头的 salt 或 iv 不合格');
  const rest = file.subarray(nl + 1);
  if (rest.length < 16) throw new FormatError('包已截断');
  const key = scryptSync(password, salt, 32, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT_MAXMEM });
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(header);
    decipher.setAuthTag(rest.subarray(rest.length - 16));
    return Buffer.concat([decipher.update(rest.subarray(0, rest.length - 16)), decipher.final()]);
  } catch {
    throw new FormatError('无法解密：口令错误，或文件被改动、截断');
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Records

export interface Manifest {
  tenantId: string;
  tenantCode: string;
  fromCheckpoint: number;
  toCheckpoint: number | null;
  toLatest: boolean;
  includeUnsignedTail: boolean;
  caseRef: string;
  exportedBy: string;
  exportedAt: string;
  counts: { keys: number; checkpoints: number; audit: number; boundary: number; unsigned: number };
}

export interface PackageKey {
  kid: string;
  fingerprint: string;
  key: KeyObject;
}

export interface PackageCheckpoint {
  body: string;
  signature: Buffer;
  parsed: CheckpointBody;
}

export interface ParsedPackage {
  manifest: Manifest;
  keys: PackageKey[];
  checkpoints: PackageCheckpoint[];
  audit: AuditRow[];
  boundary?: AuditRow;
  /** `end.records` as written, and the number of records actually before it. */
  endRecords: number;
  recordsBeforeEnd: number;
}

const RANK: Record<string, number> = { manifest: 0, key: 1, checkpoint: 2, audit: 3, boundary: 4, end: 5 };
const SESSION_TYPES = new Set(['segment', 'leaves', 'event']);
const AUDIT_FIELDS = ['t', 'seq', 'atMicros', 'type', 'actor', 'target', 'payload', 'alg', 'prevHash', 'hash'];

function parseManifest(r: unknown, where: string): Manifest {
  const fields = ['t', 'format', 'tenantId', 'tenantCode', 'scope', 'fromCheckpoint', 'toCheckpoint', 'toLatest', 'includeUnsignedTail', 'caseRef', 'exportedBy', 'exportedAt', 'counts', 'algorithms', 'instructions'];
  if (!keysExactly(r, fields)) throw new FormatError(`${where}：manifest 字段不符`);
  if (r.format !== MANIFEST_FORMAT) throw new FormatError(`${where}：manifest.format 不受支持`);
  if (r.scope !== 'audit') {
    throw new FormatError(`${where}：manifest.scope 为 ${JSON.stringify(r.scope)}；本版本校验工具只支持审计范围的取证包，不支持会话范围`);
  }
  if (!isUuid(r.tenantId) || typeof r.tenantCode !== 'string' || typeof r.caseRef !== 'string' || typeof r.instructions !== 'string') throw new FormatError(`${where}：manifest 字段类型不符`);
  if (!isInt(r.fromCheckpoint) || !(r.toCheckpoint === null || isInt(r.toCheckpoint, 1))) throw new FormatError(`${where}：manifest 检查点区间不合格`);
  if (typeof r.toLatest !== 'boolean' || typeof r.includeUnsignedTail !== 'boolean') throw new FormatError(`${where}：manifest 布尔字段不合格`);
  if (!isUuid(r.exportedBy) || typeof r.exportedAt !== 'string' || !ISO_ANY.test(r.exportedAt)) throw new FormatError(`${where}：manifest 导出人或导出时间不合格`);
  const c = r.counts;
  if (!keysExactly(c, ['keys', 'checkpoints', 'audit', 'boundary', 'unsigned']) || !Object.values(c).every((v) => isInt(v))) throw new FormatError(`${where}：manifest.counts 不合格`);
  const a = r.algorithms;
  if (!keysExactly(a, ['auditHash', 'checkpointSignature', 'kdf', 'cipher']) || a.auditHash !== 'guling-audit-v1/sha256' || a.checkpointSignature !== 'Ed25519' || a.kdf !== 'scrypt' || a.cipher !== 'aes-256-gcm') {
    throw new FormatError(`${where}：manifest.algorithms 不受支持`);
  }
  return {
    tenantId: r.tenantId,
    tenantCode: r.tenantCode,
    fromCheckpoint: r.fromCheckpoint,
    toCheckpoint: r.toCheckpoint as number | null,
    toLatest: r.toLatest,
    includeUnsignedTail: r.includeUnsignedTail,
    caseRef: r.caseRef,
    exportedBy: r.exportedBy,
    exportedAt: r.exportedAt,
    counts: c as Manifest['counts'],
  };
}

function parseKey(r: unknown, where: string): PackageKey {
  if (!keysExactly(r, ['t', 'kid', 'alg', 'spki']) || typeof r.kid !== 'string' || !KID.test(r.kid) || r.alg !== 'Ed25519' || typeof r.spki !== 'string') throw new FormatError(`${where}：key 字段不符`);
  if (!BASE64.test(r.spki)) throw new FormatError(`${where}：key.spki 不是 base64`);
  const der = Buffer.from(r.spki, 'base64');
  if (der.toString('base64') !== r.spki) throw new FormatError(`${where}：key.spki 不是规范 base64`);
  let key: KeyObject;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new FormatError(`${where}：key.spki 不是可读的公钥`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new FormatError(`${where}：公钥不是 Ed25519`);
  if (!key.export({ type: 'spki', format: 'der' }).equals(der)) throw new FormatError(`${where}：key.spki 不是规范 DER`);
  const fingerprint = sha256hex(der);
  if (fingerprint.slice(0, 16) !== r.kid) throw new FormatError(`${where}：kid 与公钥不符（应为 ${fingerprint.slice(0, 16)}）`);
  return { kid: r.kid, fingerprint, key };
}

function parseCheckpointRecord(r: unknown, where: string): PackageCheckpoint {
  if (!keysExactly(r, ['t', 'body', 'signature']) || typeof r.body !== 'string' || typeof r.signature !== 'string') throw new FormatError(`${where}：checkpoint 字段不符`);
  const parsed = parseCheckpointBody(r.body);
  if (parsed === undefined) throw new FormatError(`${where}：检查点正文不是规范格式（未知字段、类型不符或非规范 JSON）`);
  if (!BASE64URL_SIG.test(r.signature)) throw new FormatError(`${where}：检查点 #${parsed.seq} 的签名不是 64 字节 base64url`);
  return { body: r.body, signature: Buffer.from(r.signature, 'base64url'), parsed };
}

function parseAuditRecord(r: unknown, where: string): AuditRow {
  if (!keysExactly(r, AUDIT_FIELDS)) throw new FormatError(`${where}：${String((r as { t?: unknown }).t)} 字段不符`);
  if (!isInt(r.seq, 1) || typeof r.atMicros !== 'string' || !DECIMAL.test(r.atMicros)) throw new FormatError(`${where}：审计行序号或时间不合格`);
  for (const k of ['type', 'actor', 'target', 'payload', 'alg'] as const) if (typeof r[k] !== 'string') throw new FormatError(`${where}：审计行字段 ${k} 不是字符串`);
  if (!isHex64(r.prevHash) || !isHex64(r.hash)) throw new FormatError(`${where}：审计行哈希不是 64 位十六进制`);
  return r as unknown as AuditRow;
}

/** Splits and parses the NDJSON plaintext. Structural problems throw FormatError; consistency is checked later. */
export function parsePackage(plain: Buffer): ParsedPackage {
  if (plain.length === 0 || plain[plain.length - 1] !== 0x0a) throw new FormatError('明文不以换行结束');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let manifest: Manifest | undefined;
  const keys: PackageKey[] = [];
  const kids = new Set<string>();
  const checkpoints: PackageCheckpoint[] = [];
  const audit: AuditRow[] = [];
  let boundary: AuditRow | undefined;
  let endRecords: number | undefined;
  let count = 0;
  let rank = -1;
  let start = 0;
  while (start < plain.length) {
    const nl = plain.indexOf(0x0a, start);
    count++;
    const where = `第 ${count} 条记录`;
    if (nl - start > MAX_LINE) throw new FormatError(`${where}超过 1 MiB`);
    if (count > MAX_RECORDS) throw new FormatError('记录数超过 500 万');
    if (endRecords !== undefined) throw new FormatError(`${where}：end 之后还有记录`);
    let text: string;
    let rec: unknown;
    try {
      text = decoder.decode(plain.subarray(start, nl));
      rec = JSON.parse(text);
    } catch {
      throw new FormatError(`${where}不是 UTF-8 JSON`);
    }
    start = nl + 1;
    if (canonicalJson(rec) !== text) throw new FormatError(`${where}不是规范 JSON`);
    if (!isObject(rec) || typeof rec.t !== 'string') throw new FormatError(`${where}缺少记录类型 t`);
    const t = rec.t;
    if (SESSION_TYPES.has(t)) throw new FormatError(`${where}：记录类型 ${t} 属于会话范围的取证包，本版本校验工具不支持`);
    const r = RANK[t];
    if (r === undefined) throw new FormatError(`${where}：未知记录类型 ${JSON.stringify(t)}`);
    if (count === 1 && t !== 'manifest') throw new FormatError('第一条记录必须是 manifest');
    if (count > 1 && t === 'manifest') throw new FormatError(`${where}：manifest 只能出现一次`);
    if (r < rank || (t === 'boundary' && rank === r)) throw new FormatError(`${where}：记录顺序错误（${t}）`);
    rank = r;
    switch (t) {
      case 'manifest':
        manifest = parseManifest(rec, where);
        break;
      case 'key': {
        const key = parseKey(rec, where);
        if (kids.has(key.kid)) throw new FormatError(`${where}：重复的 kid ${key.kid}`);
        kids.add(key.kid);
        keys.push(key);
        break;
      }
      case 'checkpoint':
        checkpoints.push(parseCheckpointRecord(rec, where));
        break;
      case 'audit':
        audit.push(parseAuditRecord(rec, where));
        break;
      case 'boundary':
        boundary = parseAuditRecord(rec, where);
        break;
      default:
        if (!keysExactly(rec, ['t', 'records']) || !isInt(rec.records)) throw new FormatError(`${where}：end 字段不符`);
        endRecords = rec.records;
    }
  }
  if (manifest === undefined) throw new FormatError('缺少 manifest');
  if (endRecords === undefined) throw new FormatError('缺少 end 记录：包可能被截断');
  return { manifest, keys, checkpoints, audit, ...(boundary === undefined ? {} : { boundary }), endRecords, recordsBeforeEnd: count - 1 };
}

// ---------------------------------------------------------------------------------------------------------------------
// Archive copy (--archive-dir)

export interface ArchiveCopy {
  files: number;
  ignored: string[];
  /** Checkpoint seq → distinct bodies found in part 000 objects (all versions). */
  bodies: Map<number, Set<string>>;
}

const ARCHIVE_NAME = /^(\d{10})-(\d{3})(?:-r[1-9]\d{0,17})?\.(.+)\.ndjson$/;
const PART_HEADER = /^\{"t":"archive-part","checkpointSeq":"(\d{10})","part":"(\d{3})","parts":"(\d{3})"\}$/;

/** Reads objects downloaded from the archive bucket, named `<seq:10>-<part:3>[-r<n>].<versionId>.ndjson`. */
export function readArchiveDir(dir: string, tenantId: string): ArchiveCopy {
  let names: string[];
  try {
    names = readdirSync(dir).toSorted();
  } catch {
    throw new FormatError('无法读取归档目录');
  }
  const out: ArchiveCopy = { files: 0, ignored: [], bodies: new Map() };
  for (const name of names) {
    const m = ARCHIVE_NAME.exec(name);
    const path = join(dir, name);
    if (m === null || !statSync(path).isFile()) {
      out.ignored.push(`${name}（文件名不符合 <序号>-<部分>.<版本>.ndjson）`);
      continue;
    }
    if (statSync(path).size > MAX_ARCHIVE_FILE) throw new FormatError(`归档对象 ${name} 超过 16 MiB`);
    const text = readFileSync(path, 'utf8');
    const lines = text.split('\n');
    const header = PART_HEADER.exec(lines[0] ?? '');
    if (header === null || header[1] !== m[1] || header[2] !== m[2] || Number(header[2]) >= Number(header[3])) throw new FormatError(`归档对象 ${name} 的首行不符`);
    out.files++;
    if (m[2] !== '000') continue;
    let rec: unknown;
    try {
      rec = JSON.parse(lines[1] ?? '');
    } catch {
      throw new FormatError(`归档对象 ${name} 缺少检查点记录`);
    }
    if (canonicalJson(rec) !== lines[1] || !keysExactly(rec, ['t', 'body', 'signature']) || rec.t !== 'checkpoint' || typeof rec.body !== 'string') {
      throw new FormatError(`归档对象 ${name} 的检查点记录不合格`);
    }
    const body = parseCheckpointBody(rec.body);
    if (body === undefined) throw new FormatError(`归档对象 ${name} 的检查点正文不是规范格式`);
    if (body.seq !== Number(m[1])) throw new FormatError(`归档对象 ${name} 的检查点序号与文件名不符`);
    if (body.tenantId !== tenantId) {
      out.ignored.push(`${name}（属于其他租户）`);
      continue;
    }
    const set = out.bodies.get(body.seq) ?? new Set<string>();
    set.add(rec.body);
    out.bodies.set(body.seq, set);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Verification

export interface Failure {
  record: string;
  seq: number | null;
  reason: string;
}

export interface Report {
  exitCode: number;
  error?: string;
  tenantId?: string;
  tenantCode?: string;
  caseRef?: string;
  exportedAt?: string;
  checkpoints: { from: number | null; to: number | null; count: number; list: { seq: number; cutoff: string; createdAt: string; kid: string; status: string }[] };
  auditRows: number;
  signedRows: number;
  unsignedRows: number;
  unsignedRange: { from: number; to: number } | null;
  boundary: { source: 'boundary' | 'tail' | 'none'; seq: number | null; ok: boolean | null; reason?: string };
  lateSigned: { seq: number; cutoff: string; createdAt: string; hours: number }[];
  cutoffGaps: { from: number; to: number; hours: number }[];
  history: CheckpointHistory | null;
  historyCheckpoint: number | null;
  acks: (AckRef & { checkpoint: number })[];
  /** Spec 020: every DEK version recorded in the package's v2 checkpoints, and DEK break resolutions. */
  deks: (DekKeyRecord & { checkpoint: number })[];
  dekResolutions: (ResolvedBreak & { checkpoint: number })[];
  broken: number[];
  untrusted: { seq: number; kid: string; fingerprint: string | null }[];
  /** Every inconsistency found (at most 100; the text output names the first). */
  failures: Failure[];
  archive: { compared: boolean; files?: number; matched?: number[]; missing?: number[]; newer?: number[]; ignored?: string[] };
  firstFailure?: Failure;
}

const cutoffMicros = (b: CheckpointBody) => BigInt(Date.parse(b.cutoff)) * 1000n;
const hours = (ms: number) => Math.round((ms / 3_600_000) * 10) / 10;

export function emptyReport(exitCode: number, error?: string): Report {
  return {
    exitCode,
    ...(error === undefined ? {} : { error }),
    checkpoints: { from: null, to: null, count: 0, list: [] },
    auditRows: 0,
    signedRows: 0,
    unsignedRows: 0,
    unsignedRange: null,
    boundary: { source: 'none', seq: null, ok: null },
    lateSigned: [],
    cutoffGaps: [],
    history: null,
    historyCheckpoint: null,
    acks: [],
    deks: [],
    dekResolutions: [],
    broken: [],
    untrusted: [],
    failures: [],
    archive: { compared: false },
  };
}

/** Checks a parsed package against trusted fingerprints (lower-case hex) and an optional archive copy. */
export function verifyPackage(pkg: ParsedPackage, trust: ReadonlySet<string>, archive?: ArchiveCopy): Report {
  const m = pkg.manifest;
  const cps = pkg.checkpoints;
  const report = emptyReport(EXIT_OK);
  report.tenantId = m.tenantId;
  report.tenantCode = m.tenantCode;
  report.caseRef = m.caseRef;
  report.exportedAt = m.exportedAt;
  let first: Failure | undefined;
  const fail = (record: string, seq: number | null, reason: string) => {
    first ??= { record, seq, reason };
    if (report.failures.length < 100) report.failures.push({ record, seq, reason });
  };

  if (pkg.endRecords !== pkg.recordsBeforeEnd) fail('end', null, `end 记录声明 ${pkg.endRecords} 条，实际 ${pkg.recordsBeforeEnd} 条：包被截断或拼接`);

  const k = m.fromCheckpoint;
  const keys = new Map(pkg.keys.map((x) => [x.kid, x]));
  const firstCp = cps[0]?.parsed;
  const last = cps.at(-1)?.parsed;
  if (cps.length === 0 && k > 0) fail('manifest', null, `清单起点为检查点 #${k}，包内却没有检查点`);
  if (m.toCheckpoint !== null && last?.seq !== m.toCheckpoint) fail('manifest', null, `清单终点为检查点 #${m.toCheckpoint}，包内最后一个检查点为 ${last ? `#${last.seq}` : '无'}`);

  // Checkpoints
  let prev: PackageCheckpoint | undefined;
  const lastRecorded = new Map<string, number>();
  for (const cp of cps) {
    const b = cp.parsed;
    const fp = (msg: string) => fail('checkpoint', b.seq, msg);
    const key = keys.get(b.sig.kid);
    if (key === undefined || !trust.has(key.fingerprint)) report.untrusted.push({ seq: b.seq, kid: b.sig.kid, fingerprint: key?.fingerprint ?? null });
    if (key !== undefined) {
      let ok = false;
      try {
        ok = verifySignature(null, Buffer.from(cp.body, 'utf8'), key.key, cp.signature);
      } catch {
        ok = false;
      }
      if (!ok) fp('签名无效');
    }
    if (b.tenantId !== m.tenantId) fp('租户与清单不一致');
    const newBreaks = b.breaks.filter((x) => x.detectedAt === b.seq).length;
    if (b.breaks.some((x) => x.detectedAt > b.seq)) fp('breaks 中有晚于本检查点的检测序号');
    const h = b.history;
    if (prev === undefined) {
      const expected = k === 0 ? 1 : k;
      if (b.seq !== expected) fp(`首个检查点应为 #${expected}`);
      if (k === 0 && b.prevHash !== GENESIS_HASH) fp('首个检查点的 prevHash 不是创世值');
      if (k === 0) {
        if (h.breaks !== newBreaks || h.acks !== b.acks.length || h.lastAckCheckpoint !== (b.acks.length > 0 ? b.seq : null)) fp('累计历史 history 不符合累加规则');
      } else {
        // Anchor of a k > 0 package: its predecessor is not in the package, so only self-consistency.
        const lastAckOk = b.acks.length > 0 ? h.lastAckCheckpoint === b.seq : h.lastAckCheckpoint === null || h.lastAckCheckpoint < b.seq;
        if (h.breaks < newBreaks || h.acks < b.acks.length || !lastAckOk || (h.lastAckCheckpoint !== null) !== (h.acks > 0)) fp('累计历史 history 自相矛盾');
      }
    } else {
      const p = prev.parsed;
      if (b.seq !== p.seq + 1) fp(`检查点序号不连续：上一个为 #${p.seq}`);
      if (b.prevHash !== checkpointHash(prev.body)) fp(`prevHash 与检查点 #${p.seq} 不衔接`);
      if (Date.parse(b.cutoff) <= Date.parse(p.cutoff)) fp(`截止时间未递增（上一个为 ${p.cutoff}）`);
      if (b.audit.seq < p.audit.seq) fp(`audit.seq 倒退（上一个为 ${p.audit.seq}）`);
      const want = { breaks: p.history.breaks + newBreaks, acks: p.history.acks + b.acks.length, lastAckCheckpoint: b.acks.length > 0 ? b.seq : p.history.lastAckCheckpoint };
      if (h.breaks !== want.breaks || h.acks !== want.acks || h.lastAckCheckpoint !== want.lastAckCheckpoint) fp('累计历史 history 不符合累加规则');
      const gap = Date.parse(b.cutoff) - Date.parse(p.cutoff);
      if (gap > LATE_MS) report.cutoffGaps.push({ from: p.seq, to: b.seq, hours: hours(gap) });
    }
    // Spec 020 AC12: v never goes back; DEK versions recorded per series follow on; resolutions match.
    if (prev !== undefined && b.v < prev.parsed.v) fp(`检查点格式版本回退（上一个为 v${prev.parsed.v}）`);
    if (b.v === 2) {
      const keysNow = b.keys ?? [];
      for (const purpose of ['columns', 'handles']) {
        const mine = keysNow.filter((x) => x.purpose === purpose);
        if (mine.length === 0) continue;
        const before = lastRecorded.get(purpose);
        if (before !== undefined && mine[0]!.version !== before + 1) fp(`${purpose} 系列记录的 DEK 版本不衔接（上一个记录到 ${before}，本期从 ${mine[0]!.version} 开始）`);
        lastRecorded.set(purpose, mine.at(-1)!.version);
      }
      for (const x of keysNow) report.deks.push({ ...x, checkpoint: b.seq });
      const resolved = b.resolved ?? [];
      for (const r of resolved) report.dekResolutions.push({ ...r, checkpoint: b.seq });
      for (const r of resolved) {
        if (r.how === 'ack' && !b.acks.some((a) => a.kind === 'dek' && a.ackId === r.ackId && a.dekPurpose === r.dekPurpose && a.dekVersion === r.dekVersion)) fp(`DEK 断点 ${r.dekPurpose}:${r.dekVersion} 记为已确认，本期却没有对应的 dek 确认`);
      }
      if (prev !== undefined && prev.parsed.v === 2) {
        const nowKeys = new Set(b.breaks.filter((x) => x.dekPurpose !== undefined).map(dekKey));
        const gone = prev.parsed.breaks.filter((x) => x.dekPurpose !== undefined && !nowKeys.has(dekKey(x)));
        const resolvedKeys = resolved.map(dekKey).toSorted();
        if (JSON.stringify(gone.map(dekKey).toSorted()) !== JSON.stringify(resolvedKeys)) fp('消失的 DEK 断点与本期 resolved 不一致');
        for (const x of b.breaks) {
          if (x.dekPurpose === undefined || x.detectedAt === b.seq) continue;
          const was = prev.parsed.breaks.find((y) => dekKey(y) === dekKey(x));
          if (was === undefined || was.detectedAt !== x.detectedAt || was.auditSeq !== x.auditSeq) fp(`未解决的 DEK 断点 ${dekKey(x)} 没有原样重复`);
        }
      }
    }
    if (b.status === 'broken') {
      report.broken.push(b.seq);
      fp(`检查点状态为 broken（${b.breaks.map((x) => (x.dekPurpose === undefined ? `审计行 #${x.auditSeq} ${x.reason}` : `DEK ${x.dekPurpose}:${x.dekVersion} ${x.reason}`)).join('；')}）：区间跨越断点，即使之后已确认也不予通过`);
    }
    const late = Date.parse(b.createdAt) - Date.parse(b.cutoff);
    if (late > LATE_MS) report.lateSigned.push({ seq: b.seq, cutoff: b.cutoff, createdAt: b.createdAt, hours: hours(late) });
    for (const a of b.acks) report.acks.push({ ...a, checkpoint: b.seq });
    report.checkpoints.list.push({ seq: b.seq, cutoff: b.cutoff, createdAt: b.createdAt, kid: b.sig.kid, status: b.status });
    prev = cp;
  }
  report.checkpoints.count = cps.length;
  report.checkpoints.from = firstCp?.seq ?? null;
  report.checkpoints.to = last?.seq ?? null;
  report.history = last?.history ?? null;
  report.historyCheckpoint = last?.seq ?? null;

  // Audit rows: v1 chain from the anchor's head (k > 0) or genesis.
  const anchor = k > 0 && firstCp?.seq === k ? firstCp : undefined;
  let expectSeq = anchor ? anchor.audit.seq + 1 : 1;
  let prevHash = anchor ? anchor.audit.head : GENESIS_HASH;
  const bySeq = new Map<number, AuditRow>();
  for (const r of pkg.audit) {
    const fa = (msg: string) => fail('audit', r.seq, msg);
    if (r.seq !== expectSeq) {
      fa(`审计行序号不连续：应为 ${expectSeq}`);
      break;
    }
    if (r.alg !== 'sha256') {
      fa(`未知哈希算法 ${r.alg}`);
      break;
    }
    if (r.prevHash !== prevHash) {
      fa('prevHash 与上一行不衔接');
      break;
    }
    if (auditHash(m.tenantId, r) !== r.hash) {
      fa('哈希复算不符：行内容被改动');
      break;
    }
    bySeq.set(r.seq, r);
    prevHash = r.hash;
    expectSeq++;
  }

  // Each checkpoint's head and cutoff boundary.
  const boundary = pkg.boundary;
  for (const [i, cp] of cps.entries()) {
    const b = cp.parsed;
    const fp = (msg: string) => fail('checkpoint', b.seq, msg);
    const cut = cutoffMicros(b);
    if (!(i === 0 && anchor !== undefined)) {
      if (b.audit.seq === 0) {
        if (b.audit.head !== GENESIS_HASH) fp('audit.seq 为 0 但链头不是创世值');
      } else if (anchor !== undefined && b.audit.seq === anchor.audit.seq) {
        if (b.audit.head !== anchor.audit.head) fp(`链头与起点检查点 #${anchor.seq} 不符`);
      } else {
        const row = bySeq.get(b.audit.seq);
        if (row === undefined) fp(`包内缺少链头所在的审计行 #${b.audit.seq}`);
        else if (row.hash !== b.audit.head) fp(`链头与审计行 #${b.audit.seq} 的哈希不符`);
        else if (BigInt(row.atMicros) >= cut) fp(`审计行 #${row.seq} 的时间不早于截止时间 ${b.cutoff}`);
      }
    }
    const nextSeq = b.audit.seq + 1;
    const next = bySeq.get(nextSeq) ?? (boundary?.seq === nextSeq ? boundary : undefined);
    if (next !== undefined && BigInt(next.atMicros) < cut) fp(`审计行 #${next.seq} 早于截止时间 ${b.cutoff}，却未被该检查点覆盖`);
  }

  // Unsigned tail and boundary evidence.
  const lastAuditSeq = last?.audit.seq;
  const tail = pkg.audit.filter((r) => lastAuditSeq === undefined || r.seq > lastAuditSeq);
  report.auditRows = pkg.audit.length;
  report.unsignedRows = tail.length;
  report.signedRows = pkg.audit.length - tail.length;
  report.unsignedRange = tail.length > 0 ? { from: tail[0]!.seq, to: tail.at(-1)!.seq } : null;
  if (tail.length > 0 && !m.includeUnsignedTail) fail('audit', tail[0]!.seq, '清单未声明未签名尾部，包内却有最后一个检查点之后的审计行');
  if (boundary !== undefined) {
    const reason = (() => {
      if (m.includeUnsignedTail) return '清单声明了未签名尾部，不应另有 boundary 记录';
      if (last === undefined) return '包内没有检查点，不应有 boundary 记录';
      if (boundary.seq !== last.audit.seq + 1) return `boundary 应为审计行 #${last.audit.seq + 1}`;
      if (boundary.alg !== 'sha256') return `未知哈希算法 ${boundary.alg}`;
      if (boundary.prevHash !== last.audit.head) return `prevHash 与检查点 #${last.seq} 的链头不衔接`;
      if (auditHash(m.tenantId, boundary) !== boundary.hash) return '哈希复算不符：行内容被改动';
      if (BigInt(boundary.atMicros) < cutoffMicros(last)) return `时间早于检查点 #${last.seq} 的截止时间 ${last.cutoff}`;
      return undefined;
    })();
    report.boundary = { source: 'boundary', seq: boundary.seq, ok: reason === undefined, ...(reason === undefined ? {} : { reason }) };
    if (reason !== undefined) fail('boundary', boundary.seq, reason);
  } else if (tail.length > 0 && last !== undefined) {
    const t0 = tail[0]!;
    const linked = bySeq.get(t0.seq) !== undefined && t0.prevHash === last.audit.head;
    const timely = BigInt(t0.atMicros) >= cutoffMicros(last);
    const reason = !linked ? `未与检查点 #${last.seq} 的链头衔接` : !timely ? `时间早于检查点 #${last.seq} 的截止时间` : undefined;
    report.boundary = { source: 'tail', seq: t0.seq, ok: reason === undefined, ...(reason === undefined ? {} : { reason }) };
  }

  // Manifest counts. `audit` counts every audit record (tail included), `unsigned` the tail among them.
  const c = m.counts;
  const actual = { keys: pkg.keys.length, checkpoints: cps.length, audit: pkg.audit.length, boundary: boundary ? 1 : 0, unsigned: tail.length };
  for (const name of ['keys', 'checkpoints', 'audit', 'boundary', 'unsigned'] as const) {
    if (c[name] !== actual[name]) fail('manifest', null, `counts.${name} 为 ${c[name]}，实际 ${actual[name]}`);
  }

  // Archive comparison.
  if (archive !== undefined) {
    const matched: number[] = [];
    const missing: number[] = [];
    for (const [seq, set] of [...archive.bodies].toSorted(([a], [b]) => a - b)) {
      if (set.size > 1) fail('checkpoint', seq, `归档中检查点 #${seq} 有 ${set.size} 个不同正文`);
    }
    for (const cp of cps) {
      const seq = cp.parsed.seq;
      const set = archive.bodies.get(seq);
      if (set === undefined) missing.push(seq);
      else if (set.has(cp.body) && set.size === 1) matched.push(seq);
      else if (!set.has(cp.body)) fail('checkpoint', seq, '与归档副本逐字节不同');
    }
    const lastSeq = last?.seq ?? 0;
    const newer = [...archive.bodies.keys()].filter((s) => s > lastSeq).toSorted((a, b) => a - b);
    if (newer.length > 0 && m.toLatest) fail('checkpoint', newer[0]!, '归档中有比包更新的检查点：检查点表可能被截断');
    report.archive = { compared: true, files: archive.files, matched, missing, newer, ignored: archive.ignored };
  }

  if (report.untrusted.length > 0) report.exitCode = EXIT_UNTRUSTED;
  else if (first !== undefined) report.exitCode = EXIT_INCONSISTENT;
  else if (cps.length === 0) {
    // No signed anchor at all: nothing in the package can be vouched for (security review L5).
    fail('manifest', null, pkg.audit.length > 0 ? '包中没有检查点：没有已签名的锚点，全部审计行均未经签名' : '包中没有检查点，也没有审计行');
    report.exitCode = EXIT_INCONSISTENT;
  } else report.exitCode = tail.length > 0 ? EXIT_UNSIGNED : EXIT_OK;
  if (first !== undefined) report.firstFailure = first;
  return report;
}

// ---------------------------------------------------------------------------------------------------------------------
// Output

const EXIT_TEXT: Record<number, string> = {
  0: '通过',
  1: '发现不一致',
  2: '无法解密、格式错误或运行环境不符',
  3: '有检查点的公钥未被信任',
  4: '通过，但含未签名部分',
};

const flag = (n: number | null) => (n !== null && n !== 0 ? `⚠ ${n}` : String(n ?? '无'));

export function formatReport(r: Report): string {
  const out: string[] = ['古灵审计取证包校验'];
  if (r.error !== undefined) {
    out.push(`错误：${r.error}`, `结论：退出码 ${r.exitCode}（${EXIT_TEXT[r.exitCode] ?? ''}）`);
    return `${out.join('\n')}\n`;
  }
  out.push(`租户：${r.tenantId ?? ''}（${r.tenantCode ?? ''}）  案件编号：${r.caseRef ?? ''}  导出时间：${r.exportedAt ?? ''}`);
  const cp = r.checkpoints;
  if (cp.count === 0) out.push('检查点：无（包内没有签名检查点）');
  else {
    out.push(`检查点：#${cp.from} 至 #${cp.to}，共 ${cp.count} 个`);
    for (const c of cp.list) out.push(`  #${c.seq}  截止 ${c.cutoff}  签名于 ${c.createdAt}  kid ${c.kid}${c.status === 'broken' ? '  ⚠ broken' : ''}`);
  }
  out.push(`审计行：${r.auditRows} 条（检查点覆盖 ${r.signedRows} 条）`);
  if (r.unsignedRows > 0 && r.unsignedRange !== null) out.push(`⚠ 以下 ${r.unsignedRows} 条未经签名：审计行 #${r.unsignedRange.from} 至 #${r.unsignedRange.to}`);
  else out.push('未签名尾部：无');
  const bd = r.boundary;
  if (bd.source === 'none') out.push('边界证据：无（包内没有最后检查点之后的审计行）');
  else {
    const what = bd.source === 'boundary' ? 'boundary 记录' : '未签名尾部首行';
    out.push(bd.ok === true ? `边界证据：通过（${what}，审计行 #${bd.seq} 衔接最后检查点的链头，时间不早于截止时间）` : `边界证据：⚠ 不通过（${what}，审计行 #${bd.seq}：${bd.reason ?? ''}）`);
  }
  if (r.lateSigned.length === 0) out.push('迟签检查点：无');
  else for (const l of r.lateSigned) out.push(`⚠ 迟签：检查点 #${l.seq} 签名于 ${l.createdAt}，比截止时间 ${l.cutoff} 晚 ${l.hours} 小时（超过 26 小时）`);
  for (const g of r.cutoffGaps) out.push(`⚠ 提示：检查点 #${g.from} 与 #${g.to} 的截止时间相隔 ${g.hours} 小时（超过 26 小时）`);
  if (r.broken.length > 0) out.push(`⚠ broken 检查点：${r.broken.map((s) => `#${s}`).join('、')}`);
  if (r.history === null) out.push('累计历史：无');
  else {
    const h = r.history;
    out.push(`累计历史（检查点 #${r.historyCheckpoint}）：断点 ${flag(h.breaks)}，确认 ${flag(h.acks)}，最近确认的检查点 ${h.lastAckCheckpoint === null ? '无' : `⚠ #${h.lastAckCheckpoint}`}`);
  }
  if (r.acks.length === 0) out.push('包内确认：无');
  else {
    out.push(`⚠ 包内确认：${r.acks.length} 条`);
    for (const a of r.acks) {
      const detail =
        a.kind === 'chain'
          ? `断点检查点 #${a.checkpointSeq}，重新起链于审计行 #${a.rebaseSeq}`
          : a.kind === 'session'
            ? `会话 ${a.sessionId}，水位 ${a.watermark}`
            : a.kind === 'dek'
              ? `DEK ${a.dekPurpose}:${a.dekVersion} 基线改为 ${a.kcv === null || a.kcv === undefined ? '不存在' : `alg ${a.alg} KCV ${a.kcv}`}`
              : `归档检查点 #${a.checkpointSeq}`;
      out.push(`  ⚠ 检查点 #${a.checkpoint} 记录确认 ${a.ackId}（${a.kind}：${detail}）`);
    }
  }
  if (r.deks.length === 0) out.push('DEK 版本与 KCV：无（包内没有 v2 检查点记录的数据密钥）');
  else {
    out.push(`DEK 版本与 KCV：${r.deks.length} 个`);
    for (const d of r.deks) out.push(`  ${d.purpose} v${d.version}  alg ${d.alg}  KCV ${d.kcv}  首次记录于检查点 #${d.checkpoint}`);
  }
  for (const x of r.dekResolutions) out.push(`  ⚠ 检查点 #${x.checkpoint} 解决 DEK 断点 ${x.dekPurpose}:${x.dekVersion} ${x.reason}（检测于 #${x.detectedAt}，${x.how === 'ack' ? `确认 ${x.ackId}` : '已恢复'}）`);
  for (const u of r.untrusted) out.push(`⚠ 未受信任：检查点 #${u.seq} 的公钥 kid ${u.kid}${u.fingerprint === null ? '（包内没有该公钥）' : `，指纹 ${u.fingerprint} 不在 --trust 中`}`);
  const a = r.archive;
  if (!a.compared) out.push('归档比对：未与归档副本比对，无法发现检查点表被截断');
  else {
    out.push(`归档比对：已与归档副本比对（${a.files} 个对象），逐字节一致的检查点 ${a.matched?.length ?? 0} 个`);
    if ((a.missing?.length ?? 0) > 0) out.push(`  归档中缺少的检查点：${a.missing!.map((s) => `#${s}`).join('、')}`);
    if ((a.newer?.length ?? 0) > 0) out.push(`  ⚠ 归档中有比包更新的检查点：${a.newer!.map((s) => `#${s}`).join('、')}`);
    for (const n of a.ignored ?? []) out.push(`  已忽略：${n}`);
  }
  if (r.firstFailure !== undefined) {
    const f = r.firstFailure;
    out.push(`第一处不一致：${f.record}${f.seq === null ? '' : ` #${f.seq}`}：${f.reason}`);
  }
  out.push(`结论：退出码 ${r.exitCode}（${EXIT_TEXT[r.exitCode] ?? ''}）`);
  return `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Command line

const USAGE = [
  '用法：node verify.ts <取证包文件> --password-file <口令文件> --trust <指纹>[,<指纹>…] [--archive-dir <目录>] [--json]',
  '  --trust        受信任的检查点公钥指纹（SHA-256，64 位十六进制），须取自合规登记，不得取自包内',
  '  --archive-dir  从归档桶下载的该租户对象（含全部版本），用于发现检查点表被截断',
  '  --json         以一个 JSON 对象输出结果',
  '退出码：0 通过；1 发现不一致或没有已签名的检查点；2 无法解密、格式错误或运行环境不符；3 有检查点的公钥未被信任；4 通过但含未签名部分',
].join('\n');

interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: Io = { stdout: (t) => process.stdout.write(t), stderr: (t) => process.stderr.write(t) };

/** Runs the tool; returns the exit code. Never throws. */
export function run(argv: readonly string[], io: Io = defaultIo, nodeVersion: string = process.versions.node): number {
  const json = argv.includes('--json');
  const finish = (report: Report): number => {
    if (json) io.stdout(`${JSON.stringify(report)}\n`);
    else io.stdout(formatReport(report));
    return report.exitCode;
  };
  const formatFailure = (message: string, usage = false): number => {
    if (usage && !json) io.stderr(`${USAGE}\n`);
    return finish(emptyReport(EXIT_FORMAT, message));
  };
  try {
    if (!checkNodeVersion(nodeVersion)) return formatFailure(`需要 Node ${MIN_NODE_MAJOR} 或更高版本，当前为 ${nodeVersion}`);
    let values: { 'password-file'?: string | undefined; trust?: string | undefined; 'archive-dir'?: string | undefined };
    let positionals: string[];
    try {
      ({ values, positionals } = parseArgs({
        args: [...argv],
        allowPositionals: true,
        strict: true,
        options: { 'password-file': { type: 'string' }, trust: { type: 'string' }, 'archive-dir': { type: 'string' }, json: { type: 'boolean' } },
      }));
    } catch {
      return formatFailure('参数不正确', true);
    }
    const pkgPath = positionals[0];
    if (positionals.length !== 1 || pkgPath === undefined || values['password-file'] === undefined || values.trust === undefined) return formatFailure('缺少参数', true);
    const trust = new Set<string>();
    for (const part of values.trust.split(',')) {
      const fp = part.trim();
      if (!HEX64.test(fp.toLowerCase())) return formatFailure('--trust 中的指纹必须是 64 位十六进制（SHA-256）', true);
      trust.add(fp.toLowerCase());
    }
    let password: string;
    try {
      if (statSync(values['password-file']).size > MAX_PASSWORD_FILE) return formatFailure('口令文件过大');
      password = readFileSync(values['password-file'], 'utf8').replace(/[\r\n]+$/, '');
    } catch {
      return formatFailure('无法读取口令文件');
    }
    if (password === '') return formatFailure('口令文件为空');
    let file: Buffer;
    try {
      file = readFileSync(pkgPath);
    } catch {
      return formatFailure('无法读取取证包文件');
    }
    const pkg = parsePackage(openPackage(file, password));
    const archive = values['archive-dir'] === undefined ? undefined : readArchiveDir(values['archive-dir'], pkg.manifest.tenantId);
    return finish(verifyPackage(pkg, trust, archive));
  } catch (error) {
    if (error instanceof FormatError) return formatFailure(error.message);
    return formatFailure('内部错误：无法完成校验');
  }
}

function isMain(): boolean {
  try {
    const entry = process.argv[1];
    return entry !== undefined && realpathSync(entry) === realpathSync(import.meta.filename);
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = run(process.argv.slice(2));
