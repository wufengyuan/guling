// Signed audit checkpoints (spec 018, ADR-0023): pure functions, no I/O. The standalone verifier
// (tools/forensics/src/verify.ts) carries its own copy of these rules; the known-answer vectors keep both in step.
import { createHash } from 'node:crypto';
import { canonicalJson, GENESIS_HASH } from '../audit.ts';

export const SESSEV_V1 = 'guling-sessev-v1';
/** Spec 020 AC12: rows with `payload_enc` hash the stored ciphertext bytes (no key needed). */
export const SESSEV_V2 = 'guling-sessev-v2';
export const SESSEV_LEAF_V1 = 'guling-sessev-leaf-v1';
export const SESSEV_ROOT_V1 = 'guling-sessev-root-v1';
export const CHECKPOINT_KIND = 'guling-audit-checkpoint';
/** Version the archiver writes since step 4.3b (spec 020: `keys`, `resolved`, `dek` acknowledgements). */
export const CHECKPOINT_VERSION = 2;
/** Signed text limit (AC1). */
export const MAX_CHECKPOINT_BODY = 64 * 1024;
/**
 * Session anomalies listed in one checkpoint. Spec AC3 names 1000, but 1000 entries (~75 bytes each) do not fit the
 * 64 KiB body: above this many the checkpoint turns `broken` (`too-many-anomalies`) — the stricter outcome.
 */
export const MAX_ANOMALIES = 500;
/** Lookback for late-committed session events (AC3). */
export const LOOKBACK_MS = 3_600_000;

const sha256hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,18})$/;

/**
 * One `session_events` row as the database renders it (time in microseconds). Legacy rows carry `payload::text`
 * (`payloadText`); encrypted rows the stored ciphertext as standard base64 (`payloadB64`, RFC 4648 §4, padded, no line
 * breaks). The database guarantees at most one of the two (spec 020).
 */
export interface SessionEventRow {
  seq: string;
  atMicros: string;
  type: string;
  payloadText?: string | null;
  payloadB64?: string | null;
}

const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * `eh` of spec 018 AC3 / spec 020 AC12: identifiers lower-cased, numbers as decimal strings, JSON-array encoded (no
 * separator ambiguity). v2 when the row is encrypted (hash over the ciphertext), v1 otherwise.
 */
export function sessionEventHash(tenantId: string, sessionId: string, row: SessionEventRow): string {
  if (row.payloadB64 !== undefined && row.payloadB64 !== null) {
    if (!B64.test(row.payloadB64)) throw new Error('payloadB64 is not standard base64');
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

/** Byte order (`collate "C"`), not locale order. */
export const byteOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

export function eventsRoot(leaves: readonly string[]): string {
  return sha256hex(`${SESSEV_ROOT_V1}\n${leaves.toSorted(byteOrder).join('\n')}`);
}

export const EMPTY_EVENTS_ROOT = eventsRoot([]);

export type ChainBreakReason = 'head-mismatch' | 'chain-mismatch' | 'gap' | 'signature' | 'too-many-anomalies';
export const BREAK_REASONS: readonly ChainBreakReason[] = ['head-mismatch', 'chain-mismatch', 'gap', 'signature', 'too-many-anomalies'];
/** Spec 020 AC12: DEK reconciliation against the recorded baseline and the audit chain. */
export type DekBreakReason = 'dek-mismatch' | 'dek-missing' | 'dek-gap' | 'dek-unaudited';
export const DEK_BREAK_REASONS: readonly DekBreakReason[] = ['dek-mismatch', 'dek-missing', 'dek-gap', 'dek-unaudited'];
export type BreakReason = ChainBreakReason | DekBreakReason;
export type AnomalyReason = 'session-stale' | 'session-gap';
export type AckKind = 'chain' | 'session' | 'archive' | 'dek';
export type DekPurposeName = 'columns' | 'handles';

export interface ChainBreak {
  /** Checkpoint seq that detected it. */
  detectedAt: number;
  auditSeq: number;
  reason: ChainBreakReason;
}

/** A DEK break (v2 only); repeated unchanged in every checkpoint until resolved. */
export interface DekBreak {
  detectedAt: number;
  /** `audit.seq` of the checkpoint that first detected it. */
  auditSeq: number;
  dekPurpose: DekPurposeName;
  dekVersion: number;
  reason: DekBreakReason;
}

export type CheckpointBreak = ChainBreak | DekBreak;
export const isDekBreak = (b: CheckpointBreak): b is DekBreak => 'dekPurpose' in b;

/** A DEK version first recorded in this checkpoint: `kcv` is the full 32-byte KCV in lower-case hex (M9). */
export interface DekKeyRecord {
  alg: 1 | 2;
  kcv: string;
  purpose: DekPurposeName;
  version: number;
}

/** A DEK break resolved in this period: restored (mismatch / missing only) or by a `dek` acknowledgement. */
export interface ResolvedBreak {
  dekPurpose: DekPurposeName;
  dekVersion: number;
  detectedAt: number;
  how: 'restored' | 'ack';
  reason: DekBreakReason;
  ackId?: string;
}

export interface SessionAnomaly {
  sessionId: string;
  reason: AnomalyReason;
  seq: number;
}

export interface AckRef {
  ackId: string;
  kind: AckKind;
  checkpointSeq?: number;
  sessionId?: string;
  rebaseSeq?: number;
  rebaseHead?: string;
  watermark?: number;
  /** dek: the acknowledged baseline (null alg / kcv: the version is absent). */
  dekPurpose?: DekPurposeName;
  dekVersion?: number;
  alg?: 1 | 2 | null;
  kcv?: string | null;
  hash: string;
}

export interface CheckpointHistory {
  breaks: number;
  acks: number;
  lastAckCheckpoint: number | null;
}

export interface CheckpointBody {
  v: 1 | 2;
  kind: typeof CHECKPOINT_KIND;
  tenantId: string;
  seq: number;
  cutoff: string;
  createdAt: string;
  prevHash: string;
  audit: { alg: 'sha256'; seq: number; head: string };
  sessionEvents: { alg: 'sha256'; leaves: number; rows: number; root: string; anomalies: SessionAnomaly[] };
  status: 'ok' | 'broken';
  breaks: CheckpointBreak[];
  acks: AckRef[];
  history: CheckpointHistory;
  /** v2 only (required there). */
  keys?: DekKeyRecord[];
  resolved?: ResolvedBreak[];
  sig: { alg: 'Ed25519'; kid: string };
}

export function checkpointBody(fields: CheckpointBody): string {
  const text = canonicalJson(fields);
  if (Buffer.byteLength(text, 'utf8') > MAX_CHECKPOINT_BODY) throw new Error('checkpoint body exceeds 64 KiB');
  return text;
}

export const checkpointHash = (body: string) => sha256hex(body);

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isInt = (v: unknown, min = 0): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
const keysExactly = (o: unknown, required: string[], optional: string[] = []): o is Record<string, unknown> => {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) return false;
  const keys = Object.keys(o);
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k));
};

const isPurpose = (v: unknown): v is DekPurposeName => v === 'columns' || v === 'handles';

function validAck(a: unknown, v: number): a is AckRef {
  if (!keysExactly(a, ['ackId', 'kind', 'hash'], ['checkpointSeq', 'sessionId', 'rebaseSeq', 'rebaseHead', 'watermark', 'dekPurpose', 'dekVersion', 'alg', 'kcv'])) return false;
  if (typeof a.ackId !== 'string' || !UUID.test(a.ackId) || typeof a.hash !== 'string' || !HEX64.test(a.hash)) return false;
  if (a.kind === 'dek') {
    return (
      v >= 2 &&
      keysExactly(a, ['ackId', 'kind', 'hash', 'dekPurpose', 'dekVersion', 'alg', 'kcv']) &&
      isPurpose(a.dekPurpose) &&
      isInt(a.dekVersion, 1) &&
      ((a.alg === null && a.kcv === null) || ((a.alg === 1 || a.alg === 2) && typeof a.kcv === 'string' && HEX64.test(a.kcv)))
    );
  }
  if (a.dekPurpose !== undefined || a.dekVersion !== undefined || a.alg !== undefined || a.kcv !== undefined) return false;
  if (a.kind === 'chain') return isInt(a.checkpointSeq, 1) && isInt(a.rebaseSeq) && typeof a.rebaseHead === 'string' && HEX64.test(a.rebaseHead) && a.sessionId === undefined && a.watermark === undefined;
  if (a.kind === 'session') return typeof a.sessionId === 'string' && UUID.test(a.sessionId) && isInt(a.watermark) && a.checkpointSeq === undefined && a.rebaseSeq === undefined && a.rebaseHead === undefined;
  if (a.kind === 'archive') return isInt(a.checkpointSeq, 1) && a.sessionId === undefined && a.rebaseSeq === undefined && a.rebaseHead === undefined && a.watermark === undefined;
  return false;
}

/**
 * Strict parse (AC9 robustness): known fields only, exact types, and the text must be the canonical rendering of what it
 * parses to. Returns undefined for anything else.
 */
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
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const v = (raw as { v?: unknown }).v;
  if (v !== 1 && v !== 2) return undefined;
  if (!keysExactly(raw, v === 2 ? [...top, 'keys', 'resolved'] : top)) return undefined;
  const b = raw;
  if (b.kind !== CHECKPOINT_KIND) return undefined;
  if (typeof b.tenantId !== 'string' || !UUID.test(b.tenantId) || !isInt(b.seq, 1)) return undefined;
  if (typeof b.cutoff !== 'string' || !ISO_MS.test(b.cutoff) || typeof b.createdAt !== 'string' || !ISO_MS.test(b.createdAt)) return undefined;
  if (typeof b.prevHash !== 'string' || !HEX64.test(b.prevHash)) return undefined;
  const audit = b.audit;
  if (!keysExactly(audit, ['alg', 'seq', 'head']) || audit.alg !== 'sha256' || !isInt(audit.seq) || typeof audit.head !== 'string' || !HEX64.test(audit.head)) return undefined;
  const ev = b.sessionEvents;
  if (!keysExactly(ev, ['alg', 'leaves', 'rows', 'root', 'anomalies']) || ev.alg !== 'sha256' || !isInt(ev.leaves) || !isInt(ev.rows) || typeof ev.root !== 'string' || !HEX64.test(ev.root)) return undefined;
  if (!Array.isArray(ev.anomalies) || ev.anomalies.length > MAX_ANOMALIES) return undefined;
  for (const a of ev.anomalies) {
    if (!keysExactly(a, ['sessionId', 'reason', 'seq']) || typeof a.sessionId !== 'string' || !UUID.test(a.sessionId) || (a.reason !== 'session-stale' && a.reason !== 'session-gap') || !isInt(a.seq, 1)) return undefined;
  }
  if (b.status !== 'ok' && b.status !== 'broken') return undefined;
  if (!Array.isArray(b.breaks)) return undefined;
  for (const x of b.breaks) {
    if (keysExactly(x, ['detectedAt', 'auditSeq', 'reason'])) {
      if (!isInt(x.detectedAt, 1) || !isInt(x.auditSeq) || !BREAK_REASONS.includes(x.reason as ChainBreakReason)) return undefined;
    } else if (v === 2 && keysExactly(x, ['detectedAt', 'auditSeq', 'dekPurpose', 'dekVersion', 'reason'])) {
      if (!isInt(x.detectedAt, 1) || !isInt(x.auditSeq) || !isPurpose(x.dekPurpose) || !isInt(x.dekVersion, 1) || !DEK_BREAK_REASONS.includes(x.reason as DekBreakReason)) return undefined;
    } else return undefined;
  }
  if ((b.status === 'broken') !== (b.breaks.length > 0)) return undefined;
  if (!Array.isArray(b.acks) || !b.acks.every((a) => validAck(a, v))) return undefined;
  if (v === 2) {
    if (!Array.isArray(b.keys) || !Array.isArray(b.resolved)) return undefined;
    let last: DekKeyRecord | undefined;
    for (const k of b.keys) {
      if (!keysExactly(k, ['alg', 'kcv', 'purpose', 'version']) || (k.alg !== 1 && k.alg !== 2) || typeof k.kcv !== 'string' || !HEX64.test(k.kcv) || !isPurpose(k.purpose) || !isInt(k.version, 1)) return undefined;
      const rec = k as unknown as DekKeyRecord;
      if (last !== undefined && compareKeys(last, rec) >= 0) return undefined;
      last = rec;
    }
    for (const r of b.resolved) {
      const ack = keysExactly(r, ['dekPurpose', 'dekVersion', 'detectedAt', 'how', 'reason', 'ackId']);
      if (!ack && !keysExactly(r, ['dekPurpose', 'dekVersion', 'detectedAt', 'how', 'reason'])) return undefined;
      if (!isPurpose(r.dekPurpose) || !isInt(r.dekVersion, 1) || !isInt(r.detectedAt, 1) || !DEK_BREAK_REASONS.includes(r.reason as DekBreakReason)) return undefined;
      const rr = r as Record<string, unknown>;
      if (ack ? rr.how !== 'ack' || typeof rr.ackId !== 'string' || !UUID.test(rr.ackId) : rr.how !== 'restored' || (rr.reason !== 'dek-mismatch' && rr.reason !== 'dek-missing')) return undefined;
    }
  }
  const h = b.history;
  if (!keysExactly(h, ['breaks', 'acks', 'lastAckCheckpoint']) || !isInt(h.breaks) || !isInt(h.acks) || !(h.lastAckCheckpoint === null || isInt(h.lastAckCheckpoint, 1))) return undefined;
  const sig = b.sig;
  if (!keysExactly(sig, ['alg', 'kid']) || sig.alg !== 'Ed25519' || typeof sig.kid !== 'string' || !/^[0-9a-f]{16}$/.test(sig.kid)) return undefined;
  return raw as unknown as CheckpointBody;
}

/**
 * Breaks of the new checkpoint: the previous checkpoint's unresolved breaks, minus those a chain acknowledgement of
 * this period resolves (an acknowledgement of checkpoint k resolves every break detected at or before k), plus the
 * breaks detected now.
 */
export function breaksAfter(previous: readonly CheckpointBreak[], detected: readonly CheckpointBreak[], acks: readonly AckRef[]): { status: 'ok' | 'broken'; breaks: CheckpointBreak[] } {
  const resolvedUpTo = Math.max(0, ...acks.filter((a) => a.kind === 'chain').map((a) => a.checkpointSeq ?? 0));
  const breaks = [...previous.filter((b) => isDekBreak(b) || b.detectedAt > resolvedUpTo), ...detected];
  return { status: breaks.length > 0 ? 'broken' : 'ok', breaks };
}

/** Cumulative history: the previous value plus this period's new breaks and acknowledgements (AC1; the verifier re-checks). */
export function historyAfter(previous: CheckpointHistory | undefined, seq: number, newBreaks: number, acks: number): CheckpointHistory {
  const base = previous ?? { breaks: 0, acks: 0, lastAckCheckpoint: null };
  return { breaks: base.breaks + newBreaks, acks: base.acks + acks, lastAckCheckpoint: acks > 0 ? seq : base.lastAckCheckpoint };
}

/** `purpose`, then `version` ascending (the order of `keys`). */
export function compareKeys(a: { purpose: string; version: number }, b: { purpose: string; version: number }): number {
  return a.purpose === b.purpose ? a.version - b.version : a.purpose < b.purpose ? -1 : 1;
}

/** One `tenant_data_keys` row as the archiver reads it (`kcv` in lower-case hex). */
export interface DekLedgerRow {
  purpose: DekPurposeName;
  version: number;
  alg: 1 | 2;
  kcv: string;
  kekVersion: number;
}

/** `crypto.dek-created` / `crypto.dek-rewrapped` from the verified audit chain, ascending by audit seq. */
export type DekAuditEvent =
  | { type: 'crypto.dek-created'; seq: number; purpose: DekPurposeName; version: number; alg: number; kcv: string; kekVersion: number }
  | { type: 'crypto.dek-rewrapped'; seq: number; purpose: DekPurposeName; version: number; fromKek: number; toKek: number };

export interface DekReconciliation {
  keys: DekKeyRecord[];
  /** Unresolved DEK breaks after this period (carried over unchanged, plus the new ones). */
  breaks: DekBreak[];
  /** Breaks first detected now (counted in `history.breaks`). */
  detected: DekBreak[];
  resolved: ResolvedBreak[];
}

const dekId = (purpose: string, version: number) => `${purpose}:${version}`;
const key = (p: string, v: number, r: string) => `${p}:${v}:${r}`;

/**
 * Spec 020 AC12 "DEK 核对": the baseline is every earlier v2 `keys` record overridden by `dek` acknowledgements (in
 * order); `keys` lists rows above the highest recorded version per series. Breaks: dek-mismatch, dek-missing, dek-gap,
 * dek-unaudited (new rows without a matching crypto.dek-created; kek_version = the created one or the latest rewrap).
 * Unresolved breaks repeat unchanged; restored mismatch / missing and acknowledged versions move to `resolved`.
 */
export function reconcileDeks(input: {
  seq: number;
  auditSeq: number;
  /** Earlier v2 bodies, ascending. */
  recorded: readonly { keys: readonly DekKeyRecord[] }[];
  /** Every dek acknowledgement up to now (ascending), and the ids of those new in this period. */
  acks: readonly AckRef[];
  newAckIds: ReadonlySet<string>;
  previousBreaks: readonly DekBreak[];
  rows: readonly DekLedgerRow[];
  audits: readonly DekAuditEvent[];
}): DekReconciliation {
  const baseline = new Map<string, { alg: number; kcv: string } | null>();
  const maxRecorded = new Map<string, number>();
  for (const body of input.recorded) {
    for (const k of body.keys) {
      baseline.set(dekId(k.purpose, k.version), { alg: k.alg, kcv: k.kcv });
      maxRecorded.set(k.purpose, Math.max(maxRecorded.get(k.purpose) ?? 0, k.version));
    }
  }
  for (const a of input.acks) {
    if (a.kind !== 'dek') continue;
    baseline.set(dekId(a.dekPurpose!, a.dekVersion!), a.alg === null || a.alg === undefined ? null : { alg: a.alg, kcv: a.kcv! });
  }
  const acked = new Map<string, string>();
  for (const a of input.acks) if (a.kind === 'dek' && input.newAckIds.has(a.ackId)) acked.set(dekId(a.dekPurpose!, a.dekVersion!), a.ackId);
  const everAcked = new Set(input.acks.filter((a) => a.kind === 'dek').map((a) => dekId(a.dekPurpose!, a.dekVersion!)));
  const rows = new Map(input.rows.map((r) => [dekId(r.purpose, r.version), r]));

  const now: { purpose: DekPurposeName; version: number; reason: DekBreakReason }[] = [];
  for (const [id, base] of baseline) {
    const [purpose, v] = id.split(':') as [DekPurposeName, string];
    const row = rows.get(id);
    if (base === null) continue;
    if (row === undefined) now.push({ purpose, version: Number(v), reason: 'dek-missing' });
    else if (row.alg !== base.alg || row.kcv !== base.kcv) now.push({ purpose, version: Number(v), reason: 'dek-mismatch' });
  }
  for (const purpose of ['columns', 'handles'] as const) {
    const versions = input.rows.filter((r) => r.purpose === purpose).map((r) => r.version).toSorted((a, b) => a - b);
    const missing = versions.findIndex((v, i) => v !== i + 1);
    if (missing >= 0) now.push({ purpose, version: missing + 1, reason: 'dek-gap' });
  }
  const keys = input.rows
    .filter((r) => r.version > (maxRecorded.get(r.purpose) ?? 0))
    .map((r): DekKeyRecord => ({ alg: r.alg, kcv: r.kcv, purpose: r.purpose, version: r.version }))
    .toSorted(compareKeys);
  for (const k of keys) {
    const id = dekId(k.purpose, k.version);
    if (everAcked.has(id)) continue;
    const created = input.audits.find((e) => e.type === 'crypto.dek-created' && e.purpose === k.purpose && e.version === k.version);
    const row = rows.get(id)!;
    let ok = created !== undefined && created.type === 'crypto.dek-created' && created.alg === k.alg && created.kcv === k.kcv;
    if (ok && created !== undefined && created.type === 'crypto.dek-created') {
      let kek = created.kekVersion;
      for (const e of input.audits) if (e.type === 'crypto.dek-rewrapped' && e.purpose === k.purpose && e.version === k.version && e.seq > created.seq) kek = e.toKek;
      ok = row.kekVersion === kek;
    }
    if (!ok) now.push({ purpose: k.purpose, version: k.version, reason: 'dek-unaudited' });
  }

  const nowSet = new Set(now.map((n) => key(n.purpose, n.version, n.reason)));
  const breaks: DekBreak[] = [];
  const resolved: ResolvedBreak[] = [];
  const kept = new Set<string>();
  for (const b of input.previousBreaks) {
    const id = dekId(b.dekPurpose, b.dekVersion);
    const ackId = acked.get(id);
    if (ackId !== undefined) {
      resolved.push({ ackId, dekPurpose: b.dekPurpose, dekVersion: b.dekVersion, detectedAt: b.detectedAt, how: 'ack', reason: b.reason });
      continue;
    }
    if ((b.reason === 'dek-mismatch' || b.reason === 'dek-missing') && !nowSet.has(key(b.dekPurpose, b.dekVersion, b.reason))) {
      resolved.push({ dekPurpose: b.dekPurpose, dekVersion: b.dekVersion, detectedAt: b.detectedAt, how: 'restored', reason: b.reason });
      continue;
    }
    breaks.push({ ...b });
    kept.add(key(b.dekPurpose, b.dekVersion, b.reason));
  }
  const detected: DekBreak[] = [];
  for (const n of now) {
    const k = key(n.purpose, n.version, n.reason);
    if (kept.has(k) || acked.has(dekId(n.purpose, n.version))) continue;
    kept.add(k);
    const b: DekBreak = { auditSeq: input.auditSeq, dekPurpose: n.purpose, dekVersion: n.version, detectedAt: input.seq, reason: n.reason };
    breaks.push(b);
    detected.push(b);
  }
  return { keys, breaks, detected, resolved };
}

/** End of the UTC day containing `t` (the next midnight; a midnight itself maps to the following one). */
export function nextUtcMidnight(t: Date): Date {
  const d = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
  return new Date(d.getTime() + 86_400_000);
}

/** Microseconds since the epoch (decimal string) → Date (millisecond precision, for comparisons only). */
export const microsToDate = (micros: string) => new Date(Number(BigInt(micros) / 1000n));
export const dateToMicros = (d: Date) => (BigInt(d.getTime()) * 1000n).toString();
/** `a < b` for microsecond decimal strings. */
export const microsLess = (a: string, b: string) => BigInt(a) < BigInt(b);

export { GENESIS_HASH };

/** Segment of one session in one period, recomputed from its rows. */
export interface Segment {
  sessionId: string;
  from: number;
  to: number;
  segmentHash: string;
  leaf: string;
}

export function segmentOf(tenantId: string, sessionId: string, from: number, rows: readonly SessionEventRow[]): Segment {
  const hashes = rows.map((r) => sessionEventHash(tenantId, sessionId, r));
  const seg = segmentHash(hashes);
  const to = Number(rows.at(-1)!.seq);
  return { sessionId: sessionId.toLowerCase(), from, to, segmentHash: seg, leaf: leafHash(tenantId, sessionId, from, to, seg) };
}

/** Rows (seq ascending) form a gap-free run directly after `watermark`. Returns the first offending seq, or undefined. */
export function firstGap(watermark: number, rows: readonly SessionEventRow[]): number | undefined {
  let expect = watermark + 1;
  for (const r of rows) {
    if (!DECIMAL.test(r.seq) || Number(r.seq) !== expect) return expect;
    expect++;
  }
  return undefined;
}

/**
 * Recomputes one session's segments from its rows (spec 018 AC11 pre-check, `audit:verify --deep`): contiguous from 0,
 * same segment hashes and leaves, last `to` = number of rows, and the time rule — each segment's rows fall in
 * [previous cutoff − 1 h, cutoff). `cutoffs` maps checkpoint seq → cutoff. Returns the first problem, or undefined.
 */
export function sessionSegmentProblem(
  tenantId: string,
  sessionId: string,
  rows: readonly SessionEventRow[],
  segs: readonly { checkpointSeq: number; from: number; to: number; segmentHash: string; leaf: string }[],
  cutoffs: ReadonlyMap<number, Date>,
): string | undefined {
  let expect = 0;
  for (const seg of segs) {
    if (seg.from !== expect) return `segment of checkpoint ${seg.checkpointSeq} starts at ${seg.from}, expected ${expect}`;
    const part = rows.slice(seg.from, seg.to);
    if (part.length !== seg.to - seg.from || part.some((r, i) => Number(r.seq) !== seg.from + i + 1)) return `rows ${seg.from + 1}..${seg.to} missing`;
    const again = segmentOf(tenantId, sessionId, seg.from, part);
    if (again.segmentHash !== seg.segmentHash || again.leaf !== seg.leaf) return `segment of checkpoint ${seg.checkpointSeq} does not recompute`;
    const cutoff = cutoffs.get(seg.checkpointSeq);
    if (cutoff === undefined) return `checkpoint ${seg.checkpointSeq} missing`;
    const prev = cutoffs.get(seg.checkpointSeq - 1);
    const upper = dateToMicros(cutoff);
    const lower = prev === undefined ? undefined : dateToMicros(new Date(prev.getTime() - LOOKBACK_MS));
    if (part.some((r) => !microsLess(r.atMicros, upper) || (lower !== undefined && microsLess(r.atMicros, lower)))) return `segment of checkpoint ${seg.checkpointSeq} breaks the time rule`;
    expect = seg.to;
  }
  if (expect !== rows.length) return `rows after ${expect} are not covered`;
  return undefined;
}
