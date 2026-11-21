// Spec 027 AC9 / AC14 group 9 (migration 0036), on a throw-away database: the daily counts of statistical connectors
// are isolated by tenant and reachable by the data plane only. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgConnectorUsageStore } from '../src/index.ts';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

let d: ScratchDb;
const tenants: string[] = [];
const member = randomUUID();

beforeAll(async () => {
  d = await scratchDb('0036');
  await d.owner.withOwner((tx) => tx.query("select crypto_suite_init('intl')"));
  for (const code of ['cu-a', 'cu-b']) tenants.push((await d.owner.withOwner((tx) => tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [code]))).rows[0]!.id);
}, 120_000);
afterAll(async () => d?.drop());

describe('NFR-SEC-001 每日计数表按租户隔离且只有数据平面可访问', () => {
  it('counts per member and tenant in one statement; narrow on the member row; RLS hides other tenants', async () => {
    const store = new PgConnectorUsageStore(d.as('guling_dataplane'));
    const [a, b] = tenants as [string, string];
    expect(await store.count(a, 'lake', member)).toEqual({ memberCalls: 1, memberNarrow: 0, tenantCalls: 1 });
    await store.narrow(a, 'lake', member);
    expect(await store.count(a, 'lake', member)).toEqual({ memberCalls: 2, memberNarrow: 1, tenantCalls: 2 });
    expect(await store.count(b, 'lake', member)).toEqual({ memberCalls: 1, memberNarrow: 0, tenantCalls: 1 });
    const dp = d.as('guling_dataplane');
    const seen = await dp.withTenant(a, (tx) => tx.query<{ tenant_id: string }>('select tenant_id from connector_usage'));
    expect(new Set(seen.rows.map((r) => r.tenant_id))).toEqual(new Set([a]));
    // Writing another tenant's row under this tenant's setting is refused by the policy.
    await expect(dp.withTenant(a, (tx) => tx.query("insert into connector_usage (tenant_id, connector, day, subject, calls) values ($1, 'lake', current_date, 'tenant', 1)", [b]))).rejects.toThrow(/row-level security/);
  });

  it('rows older than 31 days are deleted on the first count of a day', async () => {
    const [a] = tenants as [string];
    await d.owner.withOwner((tx) => tx.query("insert into connector_usage (tenant_id, connector, day, subject, calls) values ($1, 'old', current_date - 40, 'tenant', 3), ($1, 'old', current_date - 10, 'tenant', 3)", [a]));
    const store = new PgConnectorUsageStore(d.as('guling_dataplane'));
    await store.count(a, 'old', member);
    const days = await d.owner.withOwner((tx) => tx.query<{ n: number }>("select count(*)::integer n from connector_usage where tenant_id = $1 and connector = 'old'", [a]));
    expect(days.rows[0]!.n).toBe(3); // the 10-day-old row and today's two rows
  });

  it('guling_app and every other service role have no privilege on the table', async () => {
    for (const role of ['guling_app', 'guling_gateway', 'guling_archiver', 'guling_pkgsrc'] as const) {
      await expect(d.as(role).withTenant(tenants[0]!, (tx) => tx.query('select 1 from connector_usage limit 1')), role).rejects.toThrow(/permission denied/);
    }
    const { rows } = await d.owner.withOwner((tx) =>
      tx.query<{ grantee: string }>("select distinct grantee from information_schema.role_table_grants where table_name = 'connector_usage' and grantee not in ('guling_owner', 'guling_dataplane')"),
    );
    expect(rows).toEqual([]);
  });
});
