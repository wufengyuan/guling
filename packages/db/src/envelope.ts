// Envelope-encryption adapters (spec 020): the DEK store over tenant_data_keys (migration 0019) and the column helper the
// repositories use to seal before writing and open after reading. Legacy mode (migration 0020 not yet applied): reads
// take the ciphertext when present — a decryption failure is an error, never a fallback to plaintext (L14) — and the
// plaintext column only when the ciphertext is NULL. Writes are the same in both modes: ciphertext only.
import { QuotaExceeded, type DekAlg, type DekPurpose, type DekRow, type DekState, type DekStore, type EncryptedColumn, type TenantKeyring } from '@guling/core';
import type { Database } from './pool.ts';

interface DekDbRow {
  purpose: DekPurpose;
  version: number;
  alg: number;
  wrapped: string;
  kek_version: number;
  verified_kek_version: number | null;
  kcv: Buffer;
  reserved: string;
  created_at: Date;
  not_after: Date;
  retired_at: Date | null;
}

export class PgDekStore implements DekStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async state(tenantId: string, purpose: DekPurpose): Promise<DekState> {
    return this.db.isolatedTenant(tenantId, async (tx) => {
      const t = await tx.query<{ status: string }>('select status from tenants where id = $1', [tenantId]);
      const { rows } = await tx.query<DekDbRow>(
        `select purpose, version, alg, wrapped, kek_version, verified_kek_version, kcv, reserved::text, created_at, not_after, retired_at
           from tenant_data_keys where tenant_id = $1 and purpose = $2 order by version`,
        [tenantId, purpose],
      );
      return {
        tenantStatus: t.rows[0]?.status,
        rows: rows.map(
          (r): DekRow => ({
            purpose: r.purpose,
            version: r.version,
            alg: r.alg as DekAlg,
            wrapped: r.wrapped,
            kekVersion: r.kek_version,
            verifiedKekVersion: r.verified_kek_version,
            kcv: r.kcv,
            reserved: BigInt(r.reserved),
            createdAt: r.created_at,
            notAfter: r.not_after,
            retiredAt: r.retired_at,
          }),
        ),
      };
    });
  }
  async insert(tenantId: string, row: { purpose: DekPurpose; version: number; alg: DekAlg; wrapped: string; kekVersion: number; kcv: Buffer }): Promise<boolean> {
    const { rows } = await this.db.isolatedTenant(tenantId, (tx) =>
      tx.query<{ ok: boolean }>('select dek_insert($1, $2, $3::smallint, $4, $5, $6) as ok', [row.purpose, row.version, row.alg, row.wrapped, row.kekVersion, row.kcv]),
    );
    return rows[0]!.ok;
  }
  async reserve(tenantId: string, purpose: DekPurpose, version: number, count: number): Promise<bigint | null> {
    const { rows } = await this.db.isolatedTenant(tenantId, (tx) => tx.query<{ r: string | null }>('select dek_reserve($1, $2, $3)::text as r', [purpose, version, count]));
    return rows[0]!.r === null ? null : BigInt(rows[0]!.r);
  }
  async markVerified(tenantId: string, purpose: DekPurpose, version: number, kekVersion: number): Promise<boolean> {
    const { rows } = await this.db.isolatedTenant(tenantId, (tx) => tx.query<{ ok: boolean }>('select dek_mark_verified($1, $2, $3) as ok', [purpose, version, kekVersion]));
    return rows[0]!.ok;
  }
}

export type EnvelopeMode = 'legacy' | 'sealed';

/** `legacy` while session_events.payload still exists (before migration 0020). pg_attribute: visible to every role. */
export async function envelopeMode(db: Database): Promise<EnvelopeMode> {
  const { rows } = await db.withPlatform((tx) =>
    tx.query("select 1 from pg_catalog.pg_attribute where attrelid = 'public.session_events'::regclass and attname = 'payload' and not attisdropped"),
  );
  return rows.length > 0 ? 'legacy' : 'sealed';
}

export interface SealItem {
  col: EncryptedColumn;
  rowKey: string;
  sessionId: string | null;
  /** text: string; json: any JSON value; bytes: Buffer. */
  value: unknown;
}

function encode(col: EncryptedColumn, value: unknown): Buffer {
  if (col.encoding === 'text') {
    if (typeof value !== 'string') throw new Error(`${col.table}.${col.column}: text expected`);
    return Buffer.from(value, 'utf8');
  }
  if (col.encoding === 'json') return Buffer.from(JSON.stringify(value), 'utf8');
  if (!Buffer.isBuffer(value)) throw new Error(`${col.table}.${col.column}: bytes expected`);
  return value;
}

function decode(col: EncryptedColumn, bytes: Buffer): unknown {
  if (col.encoding === 'text') return bytes.toString('utf8');
  if (col.encoding === 'json') return JSON.parse(bytes.toString('utf8'));
  return bytes;
}

/** Seals and opens column values for the repositories; one per process and DEK series. */
export class ColumnCrypto {
  readonly keyring: TenantKeyring;
  private resolved: EnvelopeMode | undefined;
  private readonly source: Database | undefined;
  private pending: Promise<void> | undefined;
  /** `mode` given, or detected from `db` on the first `ready()` (once per process: 0020 runs with the services stopped). */
  constructor(keyring: TenantKeyring, mode: EnvelopeMode | Database) {
    this.keyring = keyring;
    if (typeof mode === 'string') this.resolved = mode;
    else this.source = mode;
  }

  /** Repositories await this before building SQL that depends on the mode. */
  ready(): Promise<void> {
    if (this.resolved !== undefined) return Promise.resolve();
    this.pending ??= envelopeMode(this.source!).then(
      (m) => {
        this.resolved = m;
        if (m === 'legacy') this.keyring.log?.({ level: 'warn', event: 'crypto.legacy-plaintext', detail: '回填窗口：仍有明文列（迁移 0020 之前）' });
      },
      (error: unknown) => {
        this.pending = undefined;
        throw error;
      },
    );
    return this.pending;
  }

  get mode(): EnvelopeMode {
    if (this.resolved === undefined) throw new Error('ColumnCrypto: mode not resolved yet (await ready())');
    return this.resolved;
  }

  get legacy(): boolean {
    return this.mode === 'legacy';
  }

  /** `<alias>.<column>` in legacy mode, NULL of the right type once the plaintext column is gone. */
  plain(column: string, type: 'text' | 'jsonb' | 'bytea', alias?: string): string {
    const ref = alias ? `${alias}.${column}` : column;
    return this.legacy ? `${ref} as ${column}` : `null::${type} as ${column}`;
  }

  /** Encrypts all values with one lease (prepare n, then seal); prepared again once if the lease expired in between. */
  async seal(tenantId: string, items: SealItem[]): Promise<Buffer[]> {
    await this.ready();
    if (items.length === 0) return [];
    const plain = items.map((i) => encode(i.col, i.value));
    for (let attempt = 0; ; attempt++) {
      const lease = await this.keyring.prepare(tenantId, items.length);
      try {
        return items.map((i, k) => this.keyring.seal(lease, i.col, i.rowKey, i.sessionId, plain[k]!));
      } catch (error) {
        if (!(error instanceof QuotaExceeded) || attempt > 0) throw error;
      }
    }
  }

  async seal1(tenantId: string, col: EncryptedColumn, rowKey: string, sessionId: string | null, value: unknown): Promise<Buffer> {
    return (await this.seal(tenantId, [{ col, rowKey, sessionId, value }]))[0]!;
  }

  /** Ciphertext wins; plaintext only when there is no ciphertext (legacy rows); both NULL → null. */
  async open<T = unknown>(tenantId: string, col: EncryptedColumn, rowKey: string, sessionId: string | null, enc: Buffer | null | undefined, plain?: unknown): Promise<T | null> {
    if (enc !== null && enc !== undefined) return decode(col, await this.keyring.open(tenantId, col, rowKey, sessionId, enc)) as T;
    if (plain === null || plain === undefined) return null;
    return plain as T;
  }
}


/** Every tenant id (maintenance runs for disabled tenants too). */
export async function allTenantIds(db: Database): Promise<string[]> {
  const { rows } = await db.withPlatform((tx) => tx.query<{ id: string }>('select id from tenants order by created_at'));
  return rows.map((r) => r.id);
}

/** The server's outside-window check (spec 020 M3), through the owner function backfill_identity_state(). */
export async function backfillIdentityState(db: Database): Promise<{ canLogin: boolean; hbaRule: boolean; windowUntil: Date | null }> {
  const { rows } = await db.withPlatform((tx) => tx.query<{ can_login: boolean | null; hba_rule: boolean; window_until: Date | null }>('select can_login, hba_rule, window_until from backfill_identity_state()'));
  const r = rows[0]!;
  return { canLogin: r.can_login === true, hbaRule: r.hba_rule, windowUntil: r.window_until };
}
