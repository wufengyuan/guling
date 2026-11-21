// Archiver adapters (spec 018): run as guling_archiver (RLS applies; every call sets the tenant). Parameterised SQL only.
import type {
  ArchiveLeaf,
  ArchiveTenants,
  AuditRangeReader,
  AuditRow,
  CheckpointStore,
  DekAuditEvent,
  DekLedger,
  DekLedgerRow,
  NewCheckpoint,
  PurgeOutcome,
  Receipt,
  RetentionStore,
  SessionEventRow,
  SessionEventSource,
  StoredAck,
  StoredCheckpoint,
  StoredLeaf,
  TenantLock,
} from '@guling/core';
import type { Database, Tx } from './pool.ts';

/** created_at as Unix microseconds, computed in the database (never through a JavaScript Date). */
export const MICROS = (col: string) => `((extract(epoch from ${col}) * 1000000)::bigint)::text`;
const BATCH = 5000;

interface CheckpointDbRow {
  seq: string;
  cutoff: Date;
  status: 'ok' | 'broken';
  audit_seq: string;
  audit_head: string;
  events_root: string;
  events_leaves: number;
  events_rows: string;
  anomalies: number;
  prev_hash: string;
  body: string;
  hash: string;
  kid: string;
  signature: string;
  hash_alg: 'sha256' | 'sm3';
  created_at: Date;
}
export const CHECKPOINT_COLS = 'seq::text, cutoff, status, audit_seq::text, audit_head, events_root, events_leaves, events_rows::text, anomalies, prev_hash, body, hash, kid, signature, hash_alg, created_at';
export const toCheckpoint = (r: CheckpointDbRow): StoredCheckpoint => ({
  seq: Number(r.seq),
  cutoff: r.cutoff,
  status: r.status,
  auditSeq: Number(r.audit_seq),
  auditHead: r.audit_head,
  eventsRoot: r.events_root,
  eventsLeaves: r.events_leaves,
  eventsRows: Number(r.events_rows),
  anomalies: r.anomalies,
  prevHash: r.prev_hash,
  body: r.body,
  hash: r.hash,
  kid: r.kid,
  signature: r.signature,
  hashAlg: r.hash_alg,
  createdAt: r.created_at,
});

interface AuditDbRow {
  seq: string;
  at_us: string;
  type: string;
  actor: string;
  target: string;
  payload: string;
  alg: string;
  prev_hash: string;
  hash: string;
}
export const AUDIT_COLS = `seq::text, ${MICROS('created_at')} as at_us, type, actor, target, payload, alg, prev_hash, hash`;
export const toAuditRow = (r: AuditDbRow): AuditRow => ({ seq: Number(r.seq), atMicros: r.at_us, type: r.type, actor: r.actor, target: r.target, payload: r.payload, alg: r.alg, prevHash: r.prev_hash, hash: r.hash });

interface LeafDbRow {
  checkpoint_seq: string;
  session_id: string;
  from_seq: string;
  to_seq: string;
  segment_hash: string;
  leaf: string;
}
const LEAF_COLS = 'checkpoint_seq::text, session_id::text, from_seq::text, to_seq::text, segment_hash, leaf';
const toLeaf = (r: LeafDbRow): StoredLeaf => ({ checkpointSeq: Number(r.checkpoint_seq), sessionId: r.session_id, from: Number(r.from_seq), to: Number(r.to_seq), segmentHash: r.segment_hash, leaf: r.leaf });
const stripSeq = ({ checkpointSeq: _c, ...leaf }: StoredLeaf): ArchiveLeaf => leaf;

/** Legacy rows (before 0020) carry `payload::text`; encrypted rows the ciphertext bytes (hashed as base64, AC12). */
const eventCols = (legacy: boolean) => `seq::text, ${MICROS('created_at')} as at_us, type, ${legacy ? 'payload::text' : 'null::text'} as payload_text, payload_enc`;
interface EventDbRow {
  seq: string;
  at_us: string;
  type: string;
  payload_text: string | null;
  payload_enc: Buffer | null;
}
const toEvent = (r: EventDbRow): SessionEventRow =>
  r.payload_enc !== null ? { seq: r.seq, atMicros: r.at_us, type: r.type, payloadB64: r.payload_enc.toString('base64') } : { seq: r.seq, atMicros: r.at_us, type: r.type, payloadText: r.payload_text };

export class PgArchiveTenants implements ArchiveTenants {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async list(): Promise<{ id: string; code: string }[]> {
    return (await this.db.withPlatform((tx) => tx.query<{ id: string; code: string }>('select id::text, code from tenants order by code'))).rows;
  }
}

/** Session-level advisory lock on a dedicated connection, held for the tenant's whole round (AC5). */
export class PgTenantLock implements TenantLock {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async tryLock(tenantId: string): Promise<(() => Promise<void>) | undefined> {
    const client = await this.db.appClient();
    try {
      const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock(hashtextextended('archiver:' || $1::text, 0)) as ok", [tenantId]);
      if (rows[0]?.ok !== true) {
        client.release();
        return undefined;
      }
    } catch (error) {
      client.release();
      throw error;
    }
    return async () => {
      try {
        await client.query("select pg_advisory_unlock(hashtextextended('archiver:' || $1::text, 0))", [tenantId]);
        client.release();
      } catch (error) {
        // A broken connection drops its session locks with it.
        client.release(error instanceof Error ? error : true);
      }
    };
  }
}

export class PgCheckpointStore implements CheckpointStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async now(): Promise<Date> {
    return (await this.db.withPlatform((tx) => tx.query<{ now: Date }>('select now() as now'))).rows[0]!.now;
  }
  async platformSuite(): Promise<string> {
    return (await this.db.withPlatform((tx) => tx.query<{ suite: string }>('select guling_crypto_suite() as suite'))).rows[0]!.suite;
  }
  async latest(tenantId: string, n: number): Promise<StoredCheckpoint[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<CheckpointDbRow>(`select ${CHECKPOINT_COLS} from audit_checkpoints order by audit_checkpoints.seq desc limit $1`, [n]));
    return rows.map(toCheckpoint);
  }
  async get(tenantId: string, seq: number): Promise<StoredCheckpoint | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<CheckpointDbRow>(`select ${CHECKPOINT_COLS} from audit_checkpoints where seq = $1`, [seq]));
    return rows[0] && toCheckpoint(rows[0]);
  }
  async inCutoffRange(tenantId: string, from: Date, to: Date): Promise<StoredCheckpoint[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<CheckpointDbRow>(`select ${CHECKPOINT_COLS} from audit_checkpoints where cutoff >= $1 and cutoff <= $2 order by audit_checkpoints.seq`, [from, to]));
    return rows.map(toCheckpoint);
  }
  async leavesOf(tenantId: string, seq: number): Promise<ArchiveLeaf[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<LeafDbRow>(`select ${LEAF_COLS} from audit_checkpoint_leaves where checkpoint_seq = $1 order by audit_checkpoint_leaves.leaf collate "C"`, [seq]));
    return rows.map(toLeaf).map(stripSeq);
  }
  async segmentsOf(tenantId: string, sessionId: string): Promise<StoredLeaf[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<LeafDbRow>(`select ${LEAF_COLS} from audit_checkpoint_leaves where session_id = $1 order by audit_checkpoint_leaves.checkpoint_seq`, [sessionId]));
    return rows.map(toLeaf);
  }
  async watermarks(tenantId: string, sessionIds: readonly string[]): Promise<Map<string, number>> {
    if (sessionIds.length === 0) return new Map();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string; w: string }>(
        `select session_id::text, max(w)::text as w from (
           select session_id, max(to_seq) as w from audit_checkpoint_leaves where session_id = any($1::uuid[]) group by session_id
           union all
           select session_id, max(watermark) from audit_break_acks where kind = 'session' and session_id = any($1::uuid[]) group by session_id
         ) x group by session_id`,
        [sessionIds],
      ),
    );
    return new Map(rows.map((r) => [r.session_id, Number(r.w)]));
  }
  async insert(tenantId: string, make: (createdAt: Date) => { checkpoint: NewCheckpoint; leaves: ArchiveLeaf[] } | Promise<{ checkpoint: NewCheckpoint; leaves: ArchiveLeaf[] }>): Promise<StoredCheckpoint> {
    const { rows } = await this.db.withTenant(tenantId, async (tx) => {
      const now = (await tx.query<{ now: Date }>('select now() as now')).rows[0]!.now;
      const { checkpoint: c, leaves } = await make(now);
      await tx.query(
        `insert into audit_checkpoints (tenant_id, seq, cutoff, status, audit_seq, audit_head, events_root, events_leaves, events_rows, anomalies, prev_hash, body, hash, kid, signature, hash_alg, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now())`,
        [tenantId, c.seq, c.cutoff, c.status, c.auditSeq, c.auditHead, c.eventsRoot, c.eventsLeaves, c.eventsRows, c.anomalies, c.prevHash, c.body, c.hash, c.kid, c.signature, c.hashAlg],
      );
      for (let i = 0; i < leaves.length; i += BATCH) {
        const chunk = leaves.slice(i, i + BATCH);
        await tx.query(
          `insert into audit_checkpoint_leaves (tenant_id, checkpoint_seq, session_id, from_seq, to_seq, segment_hash, leaf, created_at)
           select $1, $2, s, f, t, h, l, now() from unnest($3::uuid[], $4::bigint[], $5::bigint[], $6::text[], $7::text[]) as u(s, f, t, h, l)`,
          [tenantId, c.seq, chunk.map((l) => l.sessionId), chunk.map((l) => l.from), chunk.map((l) => l.to), chunk.map((l) => l.segmentHash), chunk.map((l) => l.leaf)],
        );
      }
      return tx.query<CheckpointDbRow>(`select ${CHECKPOINT_COLS} from audit_checkpoints where seq = $1`, [c.seq]);
    });
    return toCheckpoint(rows[0]!);
  }
  async receipts(tenantId: string): Promise<Receipt[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ checkpoint_seq: string; part: number; parts: number; attempt: string; object_key: string; version_id: string; etag: string; checksum_sha256: string; retain_until: Date }>(
        'select checkpoint_seq::text, part, parts, attempt::text, object_key, version_id, etag, checksum_sha256, retain_until from audit_archive_receipts order by audit_archive_receipts.checkpoint_seq, audit_archive_receipts.attempt, audit_archive_receipts.part',
      ),
    );
    return rows.map((r) => ({ checkpointSeq: Number(r.checkpoint_seq), part: r.part, parts: r.parts, attempt: Number(r.attempt), objectKey: r.object_key, versionId: r.version_id, etag: r.etag, checksum: r.checksum_sha256, retainUntil: r.retain_until }));
  }
  async addReceipt(tenantId: string, r: Receipt): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `insert into audit_archive_receipts (tenant_id, checkpoint_seq, part, parts, attempt, object_key, version_id, etag, checksum_sha256, retain_until, archived_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
        [tenantId, r.checkpointSeq, r.part, r.parts, r.attempt, r.objectKey, r.versionId, r.etag, r.checksum, r.retainUntil],
      ),
    );
  }
  async acks(tenantId: string): Promise<StoredAck[]> {
    return readAcks(this.db, tenantId);
  }
  async bodies(tenantId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ body: string }>('select body from audit_checkpoints order by audit_checkpoints.seq'));
    return rows.map((r) => r.body);
  }
}

/** The archiver's view of the DEK rows (column-level grant, no wrapped value) and the DEK audits (spec 020 AC12). */
export class PgDekLedger implements DekLedger {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async rows(tenantId: string, before: Date): Promise<DekLedgerRow[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ purpose: 'columns' | 'handles'; version: number; alg: number; kcv: Buffer; kek_version: number }>('select purpose, version, alg, kcv, kek_version from tenant_data_keys where created_at < $1 order by purpose, version', [before]),
    );
    return rows.map((r) => ({ purpose: r.purpose, version: r.version, alg: r.alg as 1 | 2, kcv: r.kcv.toString('hex'), kekVersion: r.kek_version }));
  }
  async audits(tenantId: string): Promise<DekAuditEvent[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ seq: string; type: string; payload: string }>("select seq::text, type, payload from audit_events where type in ('crypto.dek-created', 'crypto.dek-rewrapped') order by seq"),
    );
    const out: DekAuditEvent[] = [];
    for (const r of rows) {
      let after: Record<string, unknown>;
      try {
        after = (JSON.parse(r.payload) as { after?: Record<string, unknown> }).after ?? {};
      } catch {
        continue; // unparseable: the row cannot vouch for anything (the version stays unaudited)
      }
      const purpose = after.purpose === 'columns' || after.purpose === 'handles' ? after.purpose : undefined;
      if (purpose === undefined || typeof after.version !== 'number') continue;
      if (r.type === 'crypto.dek-created' && typeof after.alg === 'number' && typeof after.kcv === 'string' && typeof after.kekVersion === 'number') {
        out.push({ type: 'crypto.dek-created', seq: Number(r.seq), purpose, version: after.version, alg: after.alg, kcv: after.kcv, kekVersion: after.kekVersion });
      } else if (r.type === 'crypto.dek-rewrapped' && typeof after.fromKek === 'number' && typeof after.toKek === 'number') {
        out.push({ type: 'crypto.dek-rewrapped', seq: Number(r.seq), purpose, version: after.version, fromKek: after.fromKek, toKek: after.toKek });
      }
    }
    return out;
  }
}

const num = (v: string | null) => (v === null ? null : Number(v));

export async function readAcks(db: Database, tenantId: string): Promise<StoredAck[]> {
  const { rows } = await db.withTenant(tenantId, (tx) =>
    tx.query<{
      id: string;
      seq: string;
      kind: StoredAck['kind'];
      checkpoint_seq: string | null;
      session_id: string | null;
      watermark: string | null;
      objects: { key: string; versionId: string }[] | null;
      code: string;
      ticket: string;
      rebase_seq: string | null;
      rebase_head: string | null;
      hash: string;
      created_at: Date;
      dek_purpose: 'columns' | 'handles' | null;
      dek_version: number | null;
      dek_alg: number | null;
      dek_kcv: Buffer | null;
    }>(
      'select id::text, seq::text, kind, checkpoint_seq::text, session_id::text, watermark::text, objects, code, ticket, rebase_seq::text, rebase_head, hash, created_at, dek_purpose, dek_version, dek_alg, dek_kcv from audit_break_acks order by audit_break_acks.seq',
    ),
  );
  return rows.map((r) => ({
    id: r.id,
    seq: Number(r.seq),
    kind: r.kind,
    checkpointSeq: num(r.checkpoint_seq),
    sessionId: r.session_id,
    watermark: num(r.watermark),
    objects: r.objects,
    code: r.code,
    ticket: r.ticket,
    rebaseSeq: num(r.rebase_seq),
    rebaseHead: r.rebase_head,
    dekPurpose: r.dek_purpose,
    dekVersion: r.dek_version,
    dekAlg: r.dek_alg === null ? null : (r.dek_alg as 1 | 2),
    dekKcv: r.dek_kcv === null ? null : r.dek_kcv.toString('hex'),
    hash: r.hash,
    createdAt: r.created_at,
  }));
}

export class PgAuditRangeReader implements AuditRangeReader {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async firstAt(tenantId: string): Promise<Date | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ created_at: Date }>('select created_at from audit_events order by audit_events.seq limit 1'));
    return rows[0]?.created_at;
  }
  async rowAt(tenantId: string, seq: number): Promise<AuditRow | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<AuditDbRow>(`select ${AUDIT_COLS} from audit_events where seq = $1`, [seq]));
    return rows[0] && toAuditRow(rows[0]);
  }
  async *rows(tenantId: string, afterSeq: number, throughSeq: number): AsyncGenerator<AuditRow> {
    let after = afterSeq;
    while (after < throughSeq) {
      const { rows } = await this.db.withTenant(tenantId, (tx) =>
        tx.query<AuditDbRow>(`select ${AUDIT_COLS} from audit_events where seq > $1 and seq <= $2 order by audit_events.seq limit ${BATCH}`, [after, throughSeq]),
      );
      if (rows.length === 0) return;
      for (const r of rows) yield toAuditRow(r);
      after = Number(rows.at(-1)!.seq);
    }
  }
  async algs(tenantId: string, afterSeq: number, throughSeq: number): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ alg: string }>('select distinct alg from audit_events where seq > $1 and seq <= $2', [afterSeq, throughSeq]));
    return rows.map((r) => r.alg);
  }
  async headAtCutoff(tenantId: string, cutoff: Date): Promise<{ seq: number; head: string; boundaryOk: boolean }> {
    return this.db.withTenant(tenantId, async (tx) => {
      // No audit write of this tenant is in flight while the lock is held; READ COMMITTED: the next statement sees all.
      await tx.query("select pg_advisory_xact_lock(hashtextextended('audit:' || $1::text, 0))", [tenantId]);
      const last = (await tx.query<{ seq: string; hash: string; before: boolean }>('select seq::text, hash, created_at < $1 as before from audit_events where created_at < $1 order by audit_events.seq desc limit 1', [cutoff])).rows[0];
      const seq = last === undefined ? 0 : Number(last.seq);
      const next = (await tx.query<{ after: boolean }>('select created_at >= $2 as after from audit_events where seq = $1', [seq + 1, cutoff])).rows[0];
      return { seq, head: last?.hash ?? '0'.repeat(64), boundaryOk: (last === undefined || last.before) && (next === undefined || next.after) };
    });
  }
}

export class PgSessionEventSource implements SessionEventSource {
  private readonly db: Database;
  private legacy: Promise<boolean> | undefined;
  constructor(db: Database) {
    this.db = db;
  }
  /** Detected once per process (migration 0020 runs with every service stopped). */
  private cols(): Promise<string> {
    this.legacy ??= plaintextPayloadColumnExists(this.db).catch((error: unknown) => {
      this.legacy = undefined;
      throw error;
    });
    return this.legacy.then(eventCols);
  }
  async candidates(tenantId: string, since: Date | undefined, cutoff: Date): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string }>('select distinct session_id::text from session_events where ($1::timestamptz is null or created_at >= $1) and created_at < $2', [since ?? null, cutoff]),
    );
    return rows.map((r) => r.session_id);
  }
  async rows(tenantId: string, sessionId: string, afterSeq: number, cutoff: Date): Promise<SessionEventRow[]> {
    const cols = await this.cols();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<EventDbRow>(`select ${cols} from session_events where session_id = $1 and seq > $2 and created_at < $3 order by session_events.seq`, [sessionId, afterSeq, cutoff]),
    );
    return rows.map(toEvent);
  }
  async stale(tenantId: string, before: Date): Promise<{ sessionId: string; seq: number }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string; seq: string }>(
        `with marks as (
           select session_id, max(w) as w from (
             select session_id, max(to_seq) as w from audit_checkpoint_leaves group by session_id
             union all
             select session_id, max(watermark) from audit_break_acks where kind = 'session' group by session_id) x
           group by session_id)
         select e.session_id::text, min(e.seq)::text as seq from session_events e left join marks m on m.session_id = e.session_id
         where e.created_at < $1 and e.seq > coalesce(m.w, 0) group by e.session_id`,
        [before],
      ),
    );
    return rows.map((r) => ({ sessionId: r.session_id, seq: Number(r.seq) }));
  }
  async all(tenantId: string, sessionId: string): Promise<SessionEventRow[]> {
    const cols = await this.cols();
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<EventDbRow>(`select ${cols} from session_events where session_id = $1 order by session_events.seq`, [sessionId]));
    return rows.map(toEvent);
  }
  async session(tenantId: string, sessionId: string): Promise<{ createdAt: Date; closedAt: Date | null } | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ created_at: Date; closed_at: Date | null }>('select created_at, closed_at from sessions where id = $1', [sessionId]));
    return rows[0] && { createdAt: rows[0].created_at, closedAt: rows[0].closed_at };
  }
}

export class PgRetentionStore implements RetentionStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async candidates(tenantId: string, limit: number): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string }>('select id::text from sessions_to_purge($1)', [limit]));
    return rows.map((r) => r.id);
  }
  async purge(tenantId: string, sessionId: string, maxLagDays: number): Promise<{ outcome: PurgeOutcome; events?: number; checkpointSeq?: number }> {
    const { rows } = await this.db.withTenant(tenantId, (tx: Tx) =>
      tx.query<{ outcome: PurgeOutcome; events: string | null; checkpoint_seq: string | null }>('select outcome, events::text, checkpoint_seq::text from purge_session($1, $2)', [sessionId, maxLagDays]),
    );
    const r = rows[0]!;
    return { outcome: r.outcome, ...(r.events !== null ? { events: Number(r.events) } : {}), ...(r.checkpoint_seq !== null ? { checkpointSeq: Number(r.checkpoint_seq) } : {}) };
  }
}

/**
 * Whether the plaintext column `session_events.payload` exists (archiver startup gate). Read from the catalogs, not
 * information_schema: the latter hides columns the role has no privilege on, so narrowed grants could open the gate.
 */
export const PAYLOAD_COLUMN_SQL =
  "select 1 from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid join pg_catalog.pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname = 'session_events' and a.attname = 'payload' and a.attnum > 0 and not a.attisdropped";

export async function plaintextPayloadColumnExists(db: Database): Promise<boolean> {
  return (await db.withPlatform((tx) => tx.query(PAYLOAD_COLUMN_SQL))).rows.length > 0;
}
