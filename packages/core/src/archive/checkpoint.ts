// Signed audit checkpoints (spec 018, ADR-0023): pure functions, no I/O. The standalone verifier
// (tools/forensics/src/verify.ts) carries its own copy of these rules; the known-answer vectors keep both in step.
import { createHash } from 'node:crypto';
import { canonicalJson, GENESIS_HASH } from '../audit.ts';

export const SESSEV_V1 = 'guling-sessev-v1';
export const SESSEV_LEAF_V1 = 'guling-sessev-leaf-v1';
export const SESSEV_ROOT_V1 = 'guling-sessev-root-v1';
export const CHECKPOINT_KIND = 'guling-audit-checkpoint';
export const CHECKPOINT_VERSION = 1;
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

/** One `session_events` row as the database renders it (time in microseconds, payload as `payload::text`). */
export interface SessionEventRow {
  seq: string;
  atMicros: string;
  type: string;
  payloadText: string;
}

/** `eh` of AC3: identifiers lower-cased, numbers as decimal strings, JSON-array encoded (no separator ambiguity). */
export function sessionEventHash(tenantId: string, sessionId: string, row: SessionEventRow): string {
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

export type BreakReason = 'head-mismatch' | 'chain-mismatch' | 'gap' | 'signature' | 'too-many-anomalies';
export const BREAK_REASONS: readonly BreakReason[] = ['head-mismatch', 'chain-mismatch', 'gap', 'signature', 'too-many-anomalies'];
export type AnomalyReason = 'session-stale' | 'session-gap';
export type AckKind = 'chain' | 'session' | 'archive';

export interface CheckpointBreak {
  /** Checkpoint seq that detected it. */
  detectedAt: number;
  auditSeq: number;
  reason: BreakReason;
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
  hash: string;
}

export interface CheckpointHistory {
  breaks: number;
  acks: number;
  lastAckCheckpoint: number | null;
}

export interface CheckpointBody {
  v: 1;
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

function validAck(a: unknown): a is AckRef {
  if (!keysExactly(a, ['ackId', 'kind', 'hash'], ['checkpointSeq', 'sessionId', 'rebaseSeq', 'rebaseHead', 'watermark'])) return false;
  if (typeof a.ackId !== 'string' || !UUID.test(a.ackId) || typeof a.hash !== 'string' || !HEX64.test(a.hash)) return false;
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
  if (!keysExactly(raw, top)) return undefined;
  const b = raw;
  if (b.v !== CHECKPOINT_VERSION || b.kind !== CHECKPOINT_KIND) return undefined;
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
    if (!keysExactly(x, ['detectedAt', 'auditSeq', 'reason']) || !isInt(x.detectedAt, 1) || !isInt(x.auditSeq) || !BREAK_REASONS.includes(x.reason as BreakReason)) return undefined;
  }
  if ((b.status === 'broken') !== (b.breaks.length > 0)) return undefined;
  if (!Array.isArray(b.acks) || !b.acks.every(validAck)) return undefined;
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
  const breaks = [...previous.filter((b) => b.detectedAt > resolvedUpTo), ...detected];
  return { status: breaks.length > 0 ? 'broken' : 'ok', breaks };
}

/** Cumulative history: the previous value plus this period's new breaks and acknowledgements (AC1; the verifier re-checks). */
export function historyAfter(previous: CheckpointHistory | undefined, seq: number, newBreaks: number, acks: number): CheckpointHistory {
  const base = previous ?? { breaks: 0, acks: 0, lastAckCheckpoint: null };
  return { breaks: base.breaks + newBreaks, acks: base.acks + acks, lastAckCheckpoint: acks > 0 ? seq : base.lastAckCheckpoint };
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
