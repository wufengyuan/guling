// Spec 024 AC7 / AC9 (ADR-0029): the data plane's in-memory ledger of each executor — the L3 values it was served (for
// replacement, residual and argument checks), the values it may hand back in a structured result (mode C), and its
// fetch total. Never persisted, never logged. Bounded per executor and globally; idle entries are dropped after 30 min.
import { randomBytes } from 'node:crypto';
import { containsL3Marker, L3_CLOSE, L3_OPEN, normaliseText } from './egress-guard.ts';

export const EXECUTOR_LIMITS = {
  /** L3 values per executor. */
  values: 4096,
  /** Bytes of ledger values per executor (UTF-8). */
  bytes: 512 * 1024,
  /** All ledgers together (L3 and releasable values). */
  globalBytes: 64 * 1024 * 1024,
  /** Tool result text one executor may receive (AC3). */
  fetchBytes: 48 * 1024,
  /** Idle entries are dropped (beyond the 10-minute deadline). */
  idleMs: 30 * 60_000,
} as const;

/** The marker form of an L3 value (AC7): only the data plane writes it. */
export const markL3 = (value: string): string => `${L3_OPEN}${value}${L3_CLOSE}`;

/**
 * U+27E6 / U+27E7 neutralised to `[` / `]` (AC7: every connector string, every session) — also in their `\uXXXX` escape
 * form (security review L2: the gateway decodes those escapes before its `l3-marker` rule, so an escaped bracket in a
 * connector string must not become a marker on that view).
 */
export const neutraliseMarkers = (text: string): string => {
  const out = text.replace(/⟦|\\u27e6/giu, '[').replace(/⟧|\\u27e7/giu, ']');
  // 4.10a re-review 1: a deeper escaping (e.g. an escaped backslash before `u27e6`) still forms a marker on the gateway's
  // round-by-round view — every backslash is then replaced, so no escape is left to decode.
  return containsL3Marker(out) ? out.replaceAll('\\', '/') : out;
};

/** `neutraliseMarkers` over every string value and key of a JSON-like value. */
export function neutraliseValue(value: unknown): unknown {
  if (typeof value === 'string') return neutraliseMarkers(value);
  if (Array.isArray(value)) return value.map(neutraliseValue);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [neutraliseMarkers(k), neutraliseValue(v)]));
  return value;
}

/**
 * The compact view (AC9 / design "封装" B.3): NFKC, format characters and combining marks removed, case folded, whitespace,
 * punctuation and symbols removed. Used for residual and argument checks on both sides.
 */
export function compactView(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\p{Cf}\p{M}]/gu, '')
    .toLocaleLowerCase('und')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/** A fresh process epoch (H1): 128 random bits, hex. */
export const newLedgerEpoch = (): string => randomBytes(16).toString('hex');

export interface LedgerEntry {
  tenantId: string;
  /** compact view → normalised value (the replacement form). */
  l3: Map<string, string>;
  /** Field name (last segment of the declared path) → values handed to the executor at ≤ the parent's maxLevel. */
  releasable: Map<string, Set<string>>;
  bytes: number;
  resultBytes: number;
  lastUsed: number;
}

/** One call's additions, committed only when its audit (and `markServed`) succeeded. */
export interface LedgerBatch {
  l3: string[];
  releasable: [string, string][];
  resultBytes: number;
}

const size = (s: string) => Buffer.byteLength(s, 'utf8');

export class ExecutorLedger {
  private readonly entries = new Map<string, LedgerEntry>();
  private total = 0;
  private readonly now: () => number;
  private readonly limits: Record<keyof typeof EXECUTOR_LIMITS, number>;

  constructor(opts: { now?: () => number; limits?: Partial<Record<keyof typeof EXECUTOR_LIMITS, number>> } = {}) {
    this.now = opts.now ?? Date.now;
    this.limits = { ...EXECUTOR_LIMITS, ...opts.limits };
  }

  /** The entry of an executor of this tenant (another tenant's id is indistinguishable from a missing one). */
  get(tenantId: string, executorId: string): LedgerEntry | undefined {
    this.sweep();
    const e = this.entries.get(executorId);
    if (e === undefined || e.tenantId !== tenantId) return undefined;
    e.lastUsed = this.now();
    return e;
  }

  has(tenantId: string, executorId: string): boolean {
    return this.get(tenantId, executorId) !== undefined;
  }

  resultBytes(tenantId: string, executorId: string): number {
    return this.get(tenantId, executorId)?.resultBytes ?? 0;
  }

  /** Whether one more L3 value of this size fits (per executor and globally), counting what a batch already holds. */
  fits(tenantId: string, executorId: string, value: string, batch: LedgerBatch): boolean {
    const e = this.get(tenantId, executorId);
    const pendingBytes = batch.l3.reduce((n, v) => n + size(v), 0) + batch.releasable.reduce((n, [, v]) => n + size(v), 0);
    const values = (e?.l3.size ?? 0) + batch.l3.length + 1;
    const bytes = (e?.bytes ?? 0) + pendingBytes + size(value);
    return values <= this.limits.values && bytes <= this.limits.bytes && this.total + pendingBytes + size(value) <= this.limits.globalBytes;
  }

  /** Adds a call's values (after the audit). Values whose normalised form is shorter than 2 are not kept (AC7). */
  commit(tenantId: string, executorId: string, batch: LedgerBatch): void {
    let e = this.entries.get(executorId);
    if (e !== undefined && e.tenantId !== tenantId) return;
    if (e === undefined) {
      e = { tenantId, l3: new Map(), releasable: new Map(), bytes: 0, resultBytes: 0, lastUsed: this.now() };
      this.entries.set(executorId, e);
    }
    for (const raw of batch.l3) {
      const v = normaliseText(raw);
      const c = compactView(v);
      if (v.length < 2 || c.length < 2 || e.l3.has(c)) continue;
      e.l3.set(c, v);
      e.bytes += size(v);
      this.total += size(v);
    }
    for (const [key, value] of batch.releasable) {
      const set = e.releasable.get(key) ?? new Set<string>();
      if (!set.has(value)) {
        set.add(value);
        e.bytes += size(value);
        this.total += size(value);
      }
      e.releasable.set(key, set);
    }
    e.resultBytes += batch.resultBytes;
    e.lastUsed = this.now();
  }

  /** Takes and removes the entry (sealing, AC9). */
  take(tenantId: string, executorId: string): LedgerEntry | undefined {
    const e = this.get(tenantId, executorId);
    if (e !== undefined) this.remove(executorId, e);
    return e;
  }

  /** Drops the entry (cancel path); idempotent. */
  drop(tenantId: string, executorId: string): void {
    const e = this.entries.get(executorId);
    if (e !== undefined && e.tenantId === tenantId) this.remove(executorId, e);
  }

  /** Total bytes held (diagnostics; never values). */
  get heldBytes(): number {
    return this.total;
  }

  private remove(id: string, e: LedgerEntry): void {
    this.entries.delete(id);
    this.total -= e.bytes;
  }

  private sweep(): void {
    const cutoff = this.now() - this.limits.idleMs;
    for (const [id, e] of this.entries) if (e.lastUsed < cutoff) this.remove(id, e);
  }
}

/** Whether any string or key of `args` (compact view) contains one of the ledger's compact values (AC7 "参数核对"). */
export function argsCarryLedgerValue(args: unknown, l3: ReadonlyMap<string, string>): boolean {
  if (l3.size === 0) return false;
  const strings: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') strings.push(v);
    else if (typeof v === 'number' || typeof v === 'boolean') strings.push(String(v));
    else if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v !== null && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        strings.push(k);
        walk(x);
      }
    }
  };
  walk(args);
  const compacts = strings.map((s) => compactView(normaliseText(s)));
  for (const c of l3.keys()) if (compacts.some((s) => s.includes(c))) return true;
  return false;
}
