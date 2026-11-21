// Entity handle mappings (spec 012, migration 0011; spec 020). Rows are only ever inserted; originals are encrypted by
// the caller with the handles DEK series (sealed_enc). The legacy `sealed` column is read only by the backfill.
import type { HandleRow, HandleStore } from '@guling/core';
import type { HandleScheme } from '@guling/crypto';
import type { Database } from './pool.ts';

interface Row {
  handle: string;
  namespace: string | null;
  scheme: number | null;
  sealed_enc: Buffer | null;
  inserted: boolean;
}

export class PgHandleStore implements HandleStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  /**
   * One statement: inserts what is new and returns, besides the inserted handles, the rows that existed before the
   * statement (a statement does not see its own inserts, nor rows committed concurrently after its snapshot).
   */
  async save(tenantId: string, rows: HandleRow[]): Promise<{ existing: HandleRow[]; inserted: string[] }> {
    const { rows: out } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<Row>(
        `with ins as (
           insert into entity_handles (tenant_id, handle, namespace, scheme, sealed_enc)
           select $1, h, n, s, b from unnest($2::text[], $3::text[], $4::smallint[], $5::bytea[]) as t(h, n, s, b)
           on conflict (tenant_id, handle) do nothing
           returning handle
         )
         select handle, namespace, scheme, sealed_enc, false as inserted from entity_handles where tenant_id = $1 and handle = any($2)
         union all
         select handle, null, null, null, true from ins`,
        [tenantId, rows.map((r) => r.handle), rows.map((r) => r.namespace), rows.map((r) => r.scheme), rows.map((r) => Buffer.from(r.sealedEnc!))],
      ),
    );
    return {
      existing: out.filter((r) => !r.inserted).map((r) => ({ handle: r.handle, namespace: r.namespace!, scheme: r.scheme!, sealedEnc: r.sealed_enc })),
      inserted: out.filter((r) => r.inserted).map((r) => r.handle),
    };
  }

  async load(tenantId: string, handles: string[]): Promise<HandleRow[]> {
    if (handles.length === 0) return [];
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ handle: string; namespace: string; scheme: number; sealed_enc: Buffer | null }>('select handle, namespace, scheme, sealed_enc from entity_handles where tenant_id = $1 and handle = any($2)', [tenantId, handles]),
    );
    return rows.map((r) => ({ handle: r.handle, namespace: r.namespace, scheme: r.scheme, sealedEnc: r.sealed_enc }));
  }

  /** `handle_scheme_pin()` (spec 021 AC10, data plane only): pins the tenant's scheme by the platform suite on first use. */
  async scheme(tenantId: string): Promise<HandleScheme> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ s: number }>('select handle_scheme_pin() as s'));
    const s = rows[0]?.s;
    if (s !== 1 && s !== 2) throw new Error('handle_scheme_pin returned an unknown scheme');
    return s;
  }
}

/** Master-key fingerprint check at data-plane start (spec 012 AC6): registers on first use, then compares. */
export class PgHandleKeyRegistry {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async check(scheme: number, fingerprint: string): Promise<boolean> {
    const { rows } = await this.db.platformQuery<{ ok: boolean }>('select register_handle_key($1::smallint, $2) as ok', [scheme, fingerprint]);
    return rows[0]?.ok === true;
  }
}
