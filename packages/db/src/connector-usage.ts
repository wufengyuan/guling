// Spec 027 AC9: daily counts of statistical connectors (migration 0036). One statement per call, in the tenant's
// transaction (RLS); the first count of a day deletes the tenant's rows older than 31 days.
import type { ConnectorUsageStore } from '@guling/core';
import type { Database } from './pool.ts';

export class PgConnectorUsageStore implements ConnectorUsageStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async count(tenantId: string, connector: string, memberId: string): Promise<{ memberCalls: number; memberNarrow: number; tenantCalls: number }> {
    return this.db.withTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{ subject: string; calls: number; narrow: number }>(
        `insert into connector_usage (tenant_id, connector, day, subject, calls)
         values ($1, $2, (now() at time zone 'UTC')::date, 'tenant', 1),
                ($1, $2, (now() at time zone 'UTC')::date, 'member:' || $3::uuid::text, 1)
         on conflict (tenant_id, connector, day, subject) do update set calls = connector_usage.calls + 1
         returning subject, calls, narrow`,
        [tenantId, connector, memberId],
      );
      const tenant = rows.find((r) => r.subject === 'tenant');
      const member = rows.find((r) => r.subject !== 'tenant');
      if (tenant === undefined || member === undefined) throw new Error('connector_usage: count rows missing');
      if (tenant.calls === 1) await tx.query("delete from connector_usage where tenant_id = $1 and day < (now() at time zone 'UTC')::date - 31", [tenantId]);
      return { memberCalls: member.calls, memberNarrow: member.narrow, tenantCalls: tenant.calls };
    });
  }

  async narrow(tenantId: string, connector: string, memberId: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query("update connector_usage set narrow = narrow + 1 where tenant_id = $1 and connector = $2 and day = (now() at time zone 'UTC')::date and subject = 'member:' || $3::uuid::text", [tenantId, connector, memberId]),
    );
  }
}
