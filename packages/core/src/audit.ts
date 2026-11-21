// Tamper-evident audit (spec 005, ADR-0016): the database computes the chain; this module defines the hash
// input so an independent verifier can recompute it, and the ports services use to audit atomically.
import { hashByName } from '@guling/crypto';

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

/**
 * Hash input v1 (spec 005 design; must match the trigger in migrations 0006 / 0032). The function is the one the row's
 * own `alg` names (sha256 / sm3, spec 021); an unknown `alg` throws (callers check `auditAlgStep` first).
 */
export function auditHash(tenantId: string, row: Omit<AuditRow, 'hash'>): string {
  const h = hashByName(row.alg);
  if (h === undefined) throw new Error('audit row with an unknown alg');
  const input = ['guling-audit-v1', row.alg, tenantId, String(row.seq), row.atMicros, row.type, row.actor, row.target, row.payload, row.prevHash].join('\n');
  return h.hex(Buffer.from(input, 'utf8'));
}

/** Audit-row algorithms an intl deployment accepts (spec 021 AC5: the sm suite adds sm3). */
export const INTL_AUDIT_ALGS: ReadonlySet<string> = new Set(['sha256']);
export const ALG_SWITCHED = 'audit.alg-switched';

export type AlgReason = 'unknown-alg' | 'alg-switch-missing' | 'alg-downgrade';

/**
 * Spec 021 AC5 (same wording in the database, the core and the forensics tool): the row's `alg` must be allowed; if
 * any sha256 row exists, the first sm3 row must be `audit.alg-switched`; no sha256 row may follow an sm3 row. Checked as
 * a transition from the predecessor's `alg` (undefined at genesis), which is equivalent over a whole chain.
 */
export function auditAlgStep(prevAlg: string | undefined, row: Pick<AuditRow, 'alg' | 'type'>, allowed: ReadonlySet<string>): AlgReason | undefined {
  if (!allowed.has(row.alg) || hashByName(row.alg) === undefined) return 'unknown-alg';
  if (prevAlg === 'sm3' && row.alg !== 'sm3') return 'alg-downgrade';
  if (prevAlg === 'sha256' && row.alg === 'sm3' && row.type !== ALG_SWITCHED) return 'alg-switch-missing';
  return undefined;
}

export type ChainCheck =
  | { ok: true; count: number; head: string }
  | { ok: false; seq: number; reason: 'gap' | 'prev-mismatch' | 'hash-mismatch' | AlgReason };

/**
 * Recomputes the chain of one tenant (rows ordered by seq). Reports the first sequence number at which it breaks:
 * a modified row fails its own hash; a deleted middle row leaves a gap; an inserted or reordered row breaks the
 * link to its predecessor; an algorithm outside `allowed`, a switch without `audit.alg-switched` or a downgrade breaks
 * it too (spec 021 AC5).
 */
export function verifyAuditChain(tenantId: string, rows: readonly AuditRow[], allowed: ReadonlySet<string> = INTL_AUDIT_ALGS): ChainCheck {
  let prev = GENESIS_HASH;
  let prevAlg: string | undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.seq !== i + 1) return { ok: false, seq: i + 1, reason: 'gap' };
    const step = auditAlgStep(prevAlg, row, allowed);
    if (step !== undefined) return { ok: false, seq: row.seq, reason: step };
    if (row.prevHash !== prev) return { ok: false, seq: row.seq, reason: 'prev-mismatch' };
    if (auditHash(tenantId, row) !== row.hash) return { ok: false, seq: row.seq, reason: 'hash-mismatch' };
    prev = row.hash;
    prevAlg = row.alg;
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
