// Audit log storage (spec 005): rows are appended through the ambient transaction; the chain is computed by the
// database trigger (migration 0006), never by the application.
import { DomainError, auditPayload, type AuditEvent, type AuditRow, type AuditSink } from '@guling/core';
import type { Database } from './pool.ts';

export class PgAuditSink implements AuditSink {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  /** Throws DomainError 'unavailable' (503) on any failure: the caller's transaction then rolls back. */
  async record(event: AuditEvent): Promise<void> {
    try {
      await this.db.withTenant(event.tenantId, (tx) =>
        tx.query('insert into audit_events (tenant_id, type, actor, target, payload) values ($1, $2, $3, $4, $5)', [event.tenantId, event.type, event.actor, event.target, auditPayload(event)]),
      );
    } catch (error) {
      throw new DomainError('unavailable', '审计暂不可用，操作未生效，请稍后再试', { cause: error });
    }
  }
}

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

export class PgAuditReader {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async rows(tenantId: string): Promise<AuditRow[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<AuditDbRow>(
        'select seq::text, ((extract(epoch from created_at) * 1000000)::bigint)::text as at_us, type, actor, target, payload, alg, prev_hash, hash from audit_events order by audit_events.seq',
      ),
    );
    return rows.map((r) => ({ seq: Number(r.seq), atMicros: r.at_us, type: r.type, actor: r.actor, target: r.target, payload: r.payload, alg: r.alg, prevHash: r.prev_hash, hash: r.hash }));
  }
}
