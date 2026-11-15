// Server-side reads for spec 018 (guling_app, select only): archive status, checkpoint-aware verification, retention
// (through set_tenant_session_retention), and the forensic snapshot (REPEATABLE READ READ ONLY).
import { DomainError, type ArchiveStatusStore, type AuditRow, type ForensicReader, type ForensicSnapshot, type RetentionView, type StoredCheckpoint } from '@guling/core';
import { AUDIT_COLS, CHECKPOINT_COLS, toAuditRow, toCheckpoint } from './archive.ts';
import type { Database, Tx } from './pool.ts';

type CheckpointRow = Parameters<typeof toCheckpoint>[0];
type AuditDbRow = Parameters<typeof toAuditRow>[0];
const BATCH = 5000;

const ARCHIVED_THROUGH = `select coalesce(max(seq), 0)::text as n from (
  select c.seq, c.seq - row_number() over (order by c.seq) as gap
  from audit_checkpoints c
  where exists (select 1 from (select r.attempt, max(r.parts) as parts, count(*) as n from audit_archive_receipts r where r.checkpoint_seq = c.seq group by r.attempt) a where a.n = a.parts)
) x where gap = 0`;

const retentionOf = (r: { days: number | null; pending: number | null; not_before: Date | null; now: Date }): RetentionView => {
  // A pending shortening whose cooling period has passed is the effective value (the functions compute the same).
  const applied = r.pending !== null && r.not_before !== null && r.not_before <= r.now;
  return { sessionRetentionDays: applied ? r.pending : r.days, pendingDays: applied ? null : r.pending, purgeNotBefore: applied || r.not_before === null ? null : r.not_before.toISOString() };
};

export class PgArchiveStatusStore implements ArchiveStatusStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async now(): Promise<Date> {
    return (await this.db.withPlatform((tx) => tx.query<{ now: Date }>('select now() as now'))).rows[0]!.now;
  }
  async allCheckpoints(tenantId: string): Promise<StoredCheckpoint[]> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<CheckpointRow>(`select ${CHECKPOINT_COLS} from audit_checkpoints order by audit_checkpoints.seq`))).rows.map(toCheckpoint);
  }
  async page(tenantId: string, before: number | undefined, limit: number): Promise<StoredCheckpoint[]> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<CheckpointRow>(`select ${CHECKPOINT_COLS} from audit_checkpoints where ($1::bigint is null or seq < $1) order by audit_checkpoints.seq desc limit $2`, [before ?? null, limit]))).rows.map(toCheckpoint);
  }
  async archivedThrough(tenantId: string): Promise<number> {
    return Number((await this.db.withTenant(tenantId, (tx) => tx.query<{ n: string }>(ARCHIVED_THROUGH))).rows[0]!.n);
  }
  async retention(tenantId: string): Promise<RetentionView> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ days: number | null; pending: number | null; not_before: Date | null; now: Date }>('select session_retention_days as days, session_pending_retention_days as pending, session_purge_not_before as not_before, now() as now from tenants where id = $1', [tenantId]),
    );
    if (rows[0] === undefined) throw new DomainError('not-found', '租户不存在');
    return retentionOf(rows[0]);
  }
  async setRetention(tenantId: string, days: number | null, actor: string): Promise<RetentionView> {
    try {
      await this.db.withTenant(tenantId, (tx) => tx.query('select * from set_tenant_session_retention($1, $2)', [days, actor]));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '42501') throw new DomainError('forbidden', '只有本租户状态正常的租户管理员可以修改会话保留期');
      if (code === '22023') throw new DomainError('invalid', '会话保留期须为 186–3650 天，或不清理');
      // The audit row is written inside the function: any other failure leaves nothing changed.
      throw new DomainError('unavailable', '审计暂不可用，保留期未修改，请稍后再试', { cause: error });
    }
    return this.retention(tenantId);
  }
  async rowAt(tenantId: string, seq: number): Promise<AuditRow | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<AuditDbRow>(`select ${AUDIT_COLS} from audit_events where seq = $1`, [seq]));
    return rows[0] && toAuditRow(rows[0]);
  }
  async *rowsAfter(tenantId: string, afterSeq: number): AsyncGenerator<AuditRow> {
    let after = afterSeq;
    for (;;) {
      const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<AuditDbRow>(`select ${AUDIT_COLS} from audit_events where seq > $1 order by audit_events.seq limit ${BATCH}`, [after]));
      if (rows.length === 0) return;
      for (const r of rows) yield toAuditRow(r);
      after = Number(rows.at(-1)!.seq);
    }
  }
  async firstType(tenantId: string): Promise<string | undefined> {
    return (await this.db.withTenant(tenantId, (tx) => tx.query<{ type: string }>('select type from audit_events order by audit_events.seq limit 1'))).rows[0]?.type;
  }
}

class PgForensicSnapshot implements ForensicSnapshot {
  private readonly tx: Tx;
  private readonly tenantId: string;
  constructor(tx: Tx, tenantId: string) {
    this.tx = tx;
    this.tenantId = tenantId;
  }
  async tenantCode(): Promise<string> {
    return (await this.tx.query<{ code: string }>('select code from tenants where id = $1', [this.tenantId])).rows[0]!.code;
  }
  async latestSeq(): Promise<number> {
    return Number((await this.tx.query<{ n: string }>('select coalesce(max(seq), 0)::text as n from audit_checkpoints')).rows[0]!.n);
  }
  async checkpoints(from: number, to: number): Promise<StoredCheckpoint[]> {
    return (await this.tx.query<CheckpointRow>(`select ${CHECKPOINT_COLS} from audit_checkpoints where seq between $1 and $2 order by audit_checkpoints.seq`, [from, to])).rows.map(toCheckpoint);
  }
  async *auditRows(afterSeq: number, throughSeq: number | undefined): AsyncGenerator<AuditRow> {
    let after = afterSeq;
    for (;;) {
      const { rows } = await this.tx.query<AuditDbRow>(`select ${AUDIT_COLS} from audit_events where seq > $1 and ($2::bigint is null or seq <= $2) order by audit_events.seq limit ${BATCH}`, [after, throughSeq ?? null]);
      if (rows.length === 0) return;
      for (const r of rows) yield toAuditRow(r);
      after = Number(rows.at(-1)!.seq);
    }
  }
}

export class PgForensicReader implements ForensicReader {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  inSnapshot<T>(tenantId: string, fn: (s: ForensicSnapshot) => Promise<T>): Promise<T> {
    return this.db.withTenantSnapshot(tenantId, (tx) => fn(new PgForensicSnapshot(tx, tenantId)));
  }
}
