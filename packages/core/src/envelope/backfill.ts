// The one-time backfill of pre-4.3b plaintext into ciphertext (spec 020 AC8, design "回填"). Per tenant (disabled ones
// too), per column, keyset pages of at most 500 rows: one lease per page (current, unretired version — L13), seal, an
// immediate self-check (decrypt and compare byte for byte; abort on any difference), then one transaction per page
// that calls the column's SECURITY DEFINER function for every row and backfill_audit (data.reencrypted). `changed`
// rows are re-read and retried once at the end of the round; `not-terminal` and `covered` wait for a later run.
// Resumable: progress is "plaintext rows left". Never logs content. Handle mappings are not done here (data plane, M2).
import { DomainError } from '../errors.ts';
import { ENCRYPTED_COLUMNS, type EncryptedColumn } from './columns.ts';
import type { TenantKeyring } from './keyring.ts';

export type BackfillOutcome = 'done' | 'already' | 'changed' | 'not-terminal' | 'covered' | 'missing';
export const BATCH_LIMIT = 500;

/** One plaintext row as the database renders it: the function's key arguments, the AAD row key, the plaintext bytes. */
export interface BackfillRow {
  /** Arguments that identify the row for `backfill_<table>_<column>` (e.g. [id] or [sessionId, seq]). */
  key: string[];
  rowKey: string;
  /** The session the sub-key derives from (null for tenant-scoped columns). */
  sessionId: string | null;
  /** UTF-8 of `<column>::text` (jsonb exactly as the database prints it), or the stored bytes. */
  plaintext: Buffer;
  /** sha256 of the same bytes, computed by the database (avoids encoding differences). */
  expected: Buffer;
}

export interface BackfillSource {
  /** Every tenant, disabled ones included. */
  tenants(): Promise<{ id: string; code: string }[]>;
  /** Rows of `col` with plaintext and no ciphertext, in key order after `after` (exclusive), at most `limit`. */
  page(tenantId: string, col: EncryptedColumn, after: string[] | undefined, limit: number): Promise<BackfillRow[]>;
  /** The same row read again (for `changed`); undefined when it no longer holds plaintext. */
  reread(tenantId: string, col: EncryptedColumn, key: string[]): Promise<BackfillRow | undefined>;
  /** One transaction: the column's function for each item, then backfill_audit; rolled back as a whole on any error. */
  apply(tenantId: string, col: EncryptedColumn, items: { row: BackfillRow; enc: Buffer }[], allowCovered: boolean): Promise<BackfillOutcome[]>;
  /** Sessions of `tenantId` holding rows the run backfilled although a leaf covered them (allow-covered only). */
  coveredSessions?(tenantId: string): Promise<string[]>;
}

export interface BackfillCounts {
  tenantId: string;
  code: string;
  table: string;
  column: string;
  outcomes: Partial<Record<BackfillOutcome, number>>;
}

export interface BackfillResult {
  /** 0 complete; 1 error or self-check failure; 2 not allowed (arguments / environment); 3 pending (not-terminal rows). */
  exitCode: 0 | 1 | 2 | 3;
  counts: BackfillCounts[];
  /** Per tenant and table: rows left as not-terminal (counts only). */
  pending: { tenantId: string; code: string; table: string; rows: number }[];
  covered: { tenantId: string; code: string; table: string; rows: number }[];
  skippedTenants: { tenantId: string; code: string; reason: string }[];
  error?: string;
}

/** `--allow-covered`: only with NODE_ENV explicitly development / test, GULING_ALLOW_COVERED_BACKFILL=1 and a ticket. */
export function allowCoveredBackfill(env: Record<string, string | undefined>, flag: boolean, ticket: string | undefined): { ok: true; allow: boolean } | { ok: false; error: string } {
  if (!flag) return { ok: true, allow: false };
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') return { ok: false, error: '--allow-covered 只在 NODE_ENV 明确为 development 或 test 时可用（未设置视为生产）' };
  if (env.GULING_ALLOW_COVERED_BACKFILL !== '1') return { ok: false, error: '--allow-covered 需要 GULING_ALLOW_COVERED_BACKFILL=1' };
  if (ticket === undefined || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/.test(ticket)) return { ok: false, error: '--allow-covered 需要 --ticket <工单号>' };
  return { ok: true, allow: true };
}

export class BackfillSelfCheckFailed extends Error {
  override name = 'BackfillSelfCheckFailed';
}

/** The business columns (the handle mapping is re-encrypted by the data-plane subcommand). */
export const BACKFILL_COLUMNS: readonly EncryptedColumn[] = ENCRYPTED_COLUMNS.filter((c) => c.purpose === 'columns');

export class BackfillService {
  private readonly source: BackfillSource;
  private readonly keyring: TenantKeyring;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly batch: number;
  constructor(deps: { source: BackfillSource; keyring: TenantKeyring; log: (e: Record<string, unknown>) => void; batch?: number }) {
    this.source = deps.source;
    this.keyring = deps.keyring;
    this.log = deps.log;
    this.batch = Math.min(deps.batch ?? BATCH_LIMIT, BATCH_LIMIT);
  }

  async run(opts: { allowCovered: boolean; columns?: readonly EncryptedColumn[] }): Promise<BackfillResult> {
    const result: BackfillResult = { exitCode: 0, counts: [], pending: [], covered: [], skippedTenants: [] };
    const columns = opts.columns ?? BACKFILL_COLUMNS;
    try {
      for (const t of await this.source.tenants()) {
        for (const col of columns) {
          const outcome = await this.column(t.id, col, opts.allowCovered);
          if (outcome === 'dek-unavailable') {
            result.skippedTenants.push({ tenantId: t.id, code: t.code, reason: 'backfill.dek-unavailable' });
            this.log({ level: 'alert', event: 'backfill.dek-unavailable', tenantId: t.id });
            break;
          }
          result.counts.push({ tenantId: t.id, code: t.code, table: col.table, column: col.column, outcomes: outcome });
        }
      }
    } catch (error) {
      result.exitCode = 1;
      result.error = error instanceof BackfillSelfCheckFailed ? `backfill.self-check-failed: ${error.message}` : error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'error';
      this.log({ level: 'alert', event: error instanceof BackfillSelfCheckFailed ? 'backfill.self-check-failed' : 'backfill.failed', error: result.error });
      return result;
    }
    const sum = (k: BackfillOutcome) => {
      const by = new Map<string, { tenantId: string; code: string; table: string; rows: number }>();
      for (const c of result.counts) {
        const n = c.outcomes[k] ?? 0;
        if (n === 0) continue;
        const key = `${c.tenantId}:${c.table}`;
        const e = by.get(key) ?? { tenantId: c.tenantId, code: c.code, table: c.table, rows: 0 };
        e.rows = Math.max(e.rows, n); // one row counts once per table (several columns of one to-do)
        by.set(key, e);
      }
      return [...by.values()];
    };
    result.pending = sum('not-terminal');
    result.covered = sum('covered');
    if (result.skippedTenants.length > 0) result.exitCode = 1;
    else if (result.pending.length > 0) result.exitCode = 3;
    return result;
  }

  private async column(tenantId: string, col: EncryptedColumn, allowCovered: boolean): Promise<Partial<Record<BackfillOutcome, number>> | 'dek-unavailable'> {
    const counts: Partial<Record<BackfillOutcome, number>> = {};
    const add = (o: BackfillOutcome, n = 1) => (counts[o] = (counts[o] ?? 0) + n);
    const changed: string[][] = [];
    let after: string[] | undefined;
    for (;;) {
      const rows = await this.source.page(tenantId, col, after, this.batch);
      if (rows.length === 0) break;
      const items = await this.seal(tenantId, col, rows);
      if (items === 'dek-unavailable') return items;
      const outcomes = await this.source.apply(tenantId, col, items, allowCovered);
      outcomes.forEach((o, i) => {
        add(o);
        if (o === 'changed') changed.push(rows[i]!.key);
      });
      after = rows.at(-1)!.key;
      if (rows.length < this.batch) break;
    }
    // `changed`: read again and retry once; whatever is still changed is counted for the next run.
    if (changed.length > 0) {
      counts.changed = (counts.changed ?? 0) - changed.length;
      const again: BackfillRow[] = [];
      for (const key of changed) {
        const r = await this.source.reread(tenantId, col, key);
        if (r === undefined) add('already');
        else again.push(r);
      }
      for (let i = 0; i < again.length; i += this.batch) {
        const part = again.slice(i, i + this.batch);
        const items = await this.seal(tenantId, col, part);
        if (items === 'dek-unavailable') return items;
        for (const o of await this.source.apply(tenantId, col, items, allowCovered)) add(o);
      }
      if (counts.changed === 0) delete counts.changed;
    }
    return counts;
  }

  /** One lease for the page, seal each row, then decrypt again and compare byte for byte (M1 (a) self-check). */
  private async seal(tenantId: string, col: EncryptedColumn, rows: BackfillRow[]): Promise<{ row: BackfillRow; enc: Buffer }[] | 'dek-unavailable'> {
    let lease;
    try {
      lease = await this.keyring.prepare(tenantId, rows.length);
    } catch (error) {
      if (error instanceof DomainError && error.publicCode === 'crypto-unavailable') return 'dek-unavailable';
      throw error;
    }
    const items = rows.map((row) => ({ row, enc: this.keyring.seal(lease, col, row.rowKey, row.sessionId, row.plaintext) }));
    for (const { row, enc } of items) {
      const back = await this.keyring.open(tenantId, col, row.rowKey, row.sessionId, enc);
      if (!back.equals(row.plaintext)) throw new BackfillSelfCheckFailed(`${col.table}.${col.column} ${row.rowKey}`);
    }
    return items;
  }
}

/** One handle mapping in the old scheme (the old ciphertext and its sha256 from the database). */
export interface LegacyHandle {
  handle: string;
  namespace: string;
  sealed: Buffer;
  expected: Buffer;
}

export interface HandleBackfillSource {
  tenants(): Promise<string[]>;
  page(tenantId: string, after: string | undefined, limit: number): Promise<LegacyHandle[]>;
  apply(tenantId: string, items: { row: LegacyHandle; enc: Buffer }[]): Promise<BackfillOutcome[]>;
}

/**
 * Spec 020 AC11 / M2: the data-plane subcommand. Each mapping: old-scheme decryption, the handle recomputed with the
 * HMAC key and compared (M1 (a)), sealed with the handles series, self-checked, written through
 * backfill_entity_handles_sealed with sha256(old sealed) as the expected value. Any mismatch aborts (exit 1).
 */
export async function backfillHandles(o: {
  source: HandleBackfillSource;
  keyring: TenantKeyring;
  openLegacy: (tenantId: string, handle: string, namespace: string, sealed: Buffer) => string;
  handleOf: (tenantId: string, namespace: string, raw: string) => string;
  log: (e: Record<string, unknown>) => void;
  batch?: number;
}): Promise<{ exitCode: 0 | 1; counts: Record<string, Partial<Record<BackfillOutcome, number>>>; error?: string }> {
  const batch = Math.min(o.batch ?? BATCH_LIMIT, BATCH_LIMIT);
  const counts: Record<string, Partial<Record<BackfillOutcome, number>>> = {};
  const col = ENCRYPTED_COLUMNS.find((c) => c.table === 'entity_handles')!;
  try {
    for (const tenantId of await o.source.tenants()) {
      const c: Partial<Record<BackfillOutcome, number>> = (counts[tenantId] = {});
      let after: string | undefined;
      for (;;) {
        const rows = await o.source.page(tenantId, after, batch);
        if (rows.length === 0) break;
        const lease = await o.keyring.prepare(tenantId, rows.length);
        const items: { row: LegacyHandle; enc: Buffer }[] = [];
        for (const row of rows) {
          const raw = o.openLegacy(tenantId, row.handle, row.namespace, row.sealed);
          if (o.handleOf(tenantId, row.namespace, raw) !== row.handle) throw new BackfillSelfCheckFailed(`handle HMAC mismatch (${row.namespace})`);
          const plain = Buffer.from(raw, 'utf8');
          const rk = `${row.handle}:${row.namespace}`;
          const enc = o.keyring.seal(lease, col, rk, null, plain);
          if (!(await o.keyring.open(tenantId, col, rk, null, enc)).equals(plain)) throw new BackfillSelfCheckFailed(`entity_handles.sealed (${row.namespace})`);
          items.push({ row, enc });
        }
        for (const out of await o.source.apply(tenantId, items)) c[out] = (c[out] ?? 0) + 1;
        after = rows.at(-1)!.handle;
        if (rows.length < batch) break;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'error';
    o.log({ level: 'alert', event: error instanceof BackfillSelfCheckFailed ? 'handle.integrity-failed' : 'backfill.failed', error: message });
    return { exitCode: 1, counts, error: message };
  }
  return { exitCode: 0, counts };
}
