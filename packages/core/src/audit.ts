// Tamper-evident audit (spec 005, ADR-0016): the database computes the chain; this module defines the hash
// input so an independent verifier can recompute it, and the ports services use to audit atomically.
import { createHash } from 'node:crypto';

/** Security-relevant event. Payload is a before/after summary: never message text, answers, secrets. */
export interface AuditEvent {
  type: string;
  tenantId: string;
  /** Member id, or 'system' for automatic actions. */
  actor: string;
  target: string;
  before?: unknown;
  after?: unknown;
}

/** Writes one audit row. Inside `Transactor.inTenant` it joins the ambient transaction. Throws on failure. */
export interface AuditSink {
  record(event: AuditEvent): Promise<void> | void;
}

/**
 * Runs `fn` so that every repository call for `tenantId` inside it, audit included, commits or rolls back
 * together (ADR-0016). Calls for another tenant inside `fn` are refused.
 */
export interface Transactor {
  inTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T>;
}

/** No transaction (in-memory adapters in unit tests). */
export const directTransactor: Transactor = { inTenant: (_tenantId, fn) => fn() };

/** Deterministic JSON (keys sorted at every level) so payload text is stable. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function auditPayload(event: Pick<AuditEvent, 'before' | 'after'>): string {
  return canonicalJson({ before: event.before, after: event.after });
}

export const GENESIS_HASH = '0'.repeat(64);

export interface AuditRow {
  seq: number;
  /** created_at as Unix microseconds (string: exceeds 2^53 precision guarantees only far in the future). */
  atMicros: string;
  type: string;
  actor: string;
  target: string;
  payload: string;
  alg: string;
  prevHash: string;
  hash: string;
}

/** Hash input v1 (spec 005 design; must match the trigger in migration 0006). */
export function auditHash(tenantId: string, row: Omit<AuditRow, 'hash'>): string {
  const input = ['guling-audit-v1', row.alg, tenantId, String(row.seq), row.atMicros, row.type, row.actor, row.target, row.payload, row.prevHash].join('\n');
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export type ChainCheck =
  | { ok: true; count: number; head: string }
  | { ok: false; seq: number; reason: 'gap' | 'prev-mismatch' | 'hash-mismatch' | 'unknown-alg' };

/**
 * Recomputes the chain of one tenant (rows ordered by seq). Reports the first sequence number at which it breaks:
 * a modified row fails its own hash; a deleted middle row leaves a gap; an inserted or reordered row breaks the
 * link to its predecessor.
 */
export function verifyAuditChain(tenantId: string, rows: readonly AuditRow[]): ChainCheck {
  let prev = GENESIS_HASH;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.seq !== i + 1) return { ok: false, seq: i + 1, reason: 'gap' };
    if (row.alg !== 'sha256') return { ok: false, seq: row.seq, reason: 'unknown-alg' };
    if (row.prevHash !== prev) return { ok: false, seq: row.seq, reason: 'prev-mismatch' };
    if (auditHash(tenantId, row) !== row.hash) return { ok: false, seq: row.seq, reason: 'hash-mismatch' };
    prev = row.hash;
  }
  return { ok: true, count: rows.length, head: prev };
}

/**
 * For system-side safety actions that must take effect regardless (spec 005 AC5): the audit write is attempted
 * (inside a savepoint when a transaction is open) and a failure is logged as an alert instead of thrown.
 */
export async function auditOrAlert(audit: AuditSink, event: AuditEvent, log: (e: Record<string, unknown>) => void): Promise<void> {
  try {
    await audit.record(event); // inside try: synchronous throws are caught too
  } catch (error) {
    log({ level: 'alert', event: 'audit.write-failed', auditType: event.type, tenantId: event.tenantId, target: event.target, error: String(error) });
  }
}
