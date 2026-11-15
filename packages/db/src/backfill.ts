// Backfill adapters (spec 020 AC8 / AC11): the business columns as guling_backfill (one-time identity) and the handle
// mappings as guling_dataplane (subcommand). Pages are keyset-ordered by primary key; one transaction per page calls the
// SECURITY DEFINER function of the column for every row and backfill_audit (data.reencrypted, counts only).
import { rowKeys, type BackfillOutcome, type BackfillRow, type BackfillSource, type EncryptedColumn } from '@guling/core';
import type { Database, Tx } from './pool.ts';

interface ColumnSql {
  /** FROM clause (alias t; tool_writes joins approvals for the stored session). */
  from: string;
  keys: string[];
  keyTypes: string[];
  session: string | null;
  rowKey: (k: string[]) => string;
}

const byId = (table: string, session: string | null): ColumnSql => ({ from: `public.${table} t`, keys: ['t.id'], keyTypes: ['uuid'], session, rowKey: (k) => rowKeys.id(k[0]!) });
const SQL: Record<string, ColumnSql> = {
  sessions: byId('sessions', 't.id'),
  session_events: { from: 'public.session_events t', keys: ['t.session_id', 't.seq'], keyTypes: ['uuid', 'bigint'], session: 't.session_id', rowKey: (k) => rowKeys.event(k[0]!, BigInt(k[1]!)) },
  approvals: byId('approvals', 't.session_id'),
  tool_writes: {
    from: 'public.tool_writes t join public.approvals a on a.tenant_id = t.tenant_id and a.id = t.approval_id',
    keys: ['t.approval_id'],
    keyTypes: ['uuid'],
    session: 'a.session_id',
    rowKey: (k) => rowKeys.approval(k[0]!),
  },
  space_grants: byId('space_grants', null),
  break_glass: byId('break_glass', 't.session_id'),
};

function sqlOf(col: EncryptedColumn): ColumnSql {
  const s = SQL[col.table];
  if (s === undefined || col.purpose !== 'columns') throw new Error(`not a backfill column: ${col.table}.${col.column}`);
  return s;
}

interface Row {
  k0: string;
  k1: string | null;
  s: string | null;
  p: string;
  h: Buffer;
}

export class PgBackfillSource implements BackfillSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async tenants(): Promise<{ id: string; code: string }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ id: string; code: string }>('select id::text, code from tenants order by id'));
    return rows;
  }
  private select(col: EncryptedColumn): string {
    const s = sqlOf(col);
    const keys = s.keys.map((k, i) => `${k}::text as k${i}`).join(', ');
    return `select ${keys}${s.keys.length === 1 ? ', null::text as k1' : ''}, ${s.session === null ? 'null::text' : `${s.session}::text`} as s,
                   t.${col.column}::text as p, sha256(convert_to(t.${col.column}::text, 'UTF8')) as h
              from ${s.from}
             where t.tenant_id = $1 and t.${col.column} is not null and t.${col.column}_enc is null`;
  }
  private toRow(col: EncryptedColumn, r: Row): BackfillRow {
    const key = r.k1 === null ? [r.k0] : [r.k0, r.k1];
    return { key, rowKey: sqlOf(col).rowKey(key), sessionId: r.s, plaintext: Buffer.from(r.p, 'utf8'), expected: r.h };
  }
  async page(tenantId: string, col: EncryptedColumn, after: string[] | undefined, limit: number): Promise<BackfillRow[]> {
    const s = sqlOf(col);
    const params: unknown[] = [tenantId, limit];
    let cond = '';
    if (after !== undefined) {
      cond = ` and (${s.keys.join(', ')}) > (${after.map((_, i) => `$${i + 3}::${s.keyTypes[i]}`).join(', ')})`;
      params.push(...after);
    }
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`${this.select(col)}${cond} order by ${s.keys.join(', ')} limit $2`, params));
    return rows.map((r) => this.toRow(col, r));
  }
  async reread(tenantId: string, col: EncryptedColumn, key: string[]): Promise<BackfillRow | undefined> {
    const s = sqlOf(col);
    const cond = s.keys.map((k, i) => `${k} = $${i + 2}::${s.keyTypes[i]}`).join(' and ');
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`${this.select(col)} and ${cond}`, [tenantId, ...key]));
    return rows[0] && this.toRow(col, rows[0]);
  }
  async apply(tenantId: string, col: EncryptedColumn, items: { row: BackfillRow; enc: Buffer }[], allowCovered: boolean): Promise<BackfillOutcome[]> {
    const s = sqlOf(col);
    const fn = `backfill_${col.table}_${col.column}`;
    const args = s.keys.map((_, i) => `$${i + 1}::${s.keyTypes[i]}`).join(', ');
    const n = s.keys.length;
    return this.db.withTenant(tenantId, async (tx) => {
      if (allowCovered) await tx.query("select set_config('guling.backfill_allow_covered', 'on', true)");
      const out: BackfillOutcome[] = [];
      for (const { row, enc } of items) {
        const { rows } = await tx.query<{ r: BackfillOutcome }>(`select ${fn}(${args}, $${n + 1}, $${n + 2}) as r`, [...row.key, row.expected, enc]);
        out.push(rows[0]!.r);
      }
      await audit(tx, col.table, col.column, items.map((i) => i.row.rowKey), out);
      return out;
    });
  }
  /** Sessions holding backfilled rows that a leaf covers (to acknowledge with `pnpm audit:ack --session`). */
  async coveredSessions(tenantId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string }>(
        `select distinct e.session_id::text from public.session_events e
          where e.payload_enc is not null and e.seq <= coalesce((select max(l.to_seq) from public.audit_checkpoint_leaves l where l.tenant_id = e.tenant_id and l.session_id = e.session_id), 0)`,
      ),
    );
    return rows.map((r) => r.session_id);
  }
}

async function audit(tx: Tx, table: string, column: string, keys: string[], outcomes: BackfillOutcome[]): Promise<void> {
  const counts: Record<string, number> = {};
  for (const o of outcomes) counts[o] = (counts[o] ?? 0) + 1;
  await tx.query('select backfill_audit($1, $2, $3, $4, $5, $6::jsonb)', [table, column, outcomes.length, keys[0] ?? null, keys.at(-1) ?? null, JSON.stringify(counts)]);
}

/** One stored handle mapping in the old scheme (spec 020 AC11): the old ciphertext and its sha256 (the expected value). */
export interface LegacyHandleRow {
  handle: string;
  namespace: string;
  sealed: Buffer;
  expected: Buffer;
}

/** The data-plane side of the handle backfill (guling_dataplane; backfill_entity_handles_sealed and backfill_audit). */
export class PgHandleBackfillSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async tenants(): Promise<string[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ id: string }>('select id::text from tenants order by id'));
    return rows.map((r) => r.id);
  }
  async page(tenantId: string, after: string | undefined, limit: number): Promise<LegacyHandleRow[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ handle: string; namespace: string; sealed: Buffer; h: Buffer }>(
        `select handle, namespace, sealed, sha256(sealed) as h from entity_handles
          where tenant_id = $1 and sealed is not null and sealed_enc is null and ($2::text is null or handle > $2) order by handle limit $3`,
        [tenantId, after ?? null, limit],
      ),
    );
    return rows.map((r) => ({ handle: r.handle, namespace: r.namespace, sealed: r.sealed, expected: r.h }));
  }
  async apply(tenantId: string, items: { row: LegacyHandleRow; enc: Buffer }[]): Promise<BackfillOutcome[]> {
    return this.db.withTenant(tenantId, async (tx) => {
      const out: BackfillOutcome[] = [];
      for (const { row, enc } of items) out.push((await tx.query<{ r: BackfillOutcome }>('select backfill_entity_handles_sealed($1, $2, $3) as r', [row.handle, row.expected, enc])).rows[0]!.r);
      await audit(tx, 'entity_handles', 'sealed', items.map((i) => rowKeys.handle(i.row.handle, i.row.namespace)), out);
      return out;
    });
  }
}
