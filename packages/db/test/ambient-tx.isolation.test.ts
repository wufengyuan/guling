// ADR-0016: the ambient tenant transaction makes business changes and audit rows commit or roll back together.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, PgAuditReader, PgAuditSink, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';

const db = new Database(localDbConfig());
const sink = new PgAuditSink(db);
const reader = new PgAuditReader(db);
const suffix = randomUUID().slice(0, 8);
let A = '';
let B = '';
const spaceName = (tenantId: string, id: string) => db.withTenant(tenantId, async (tx) => (await tx.query<{ name: string }>('select name from spaces where id = $1', [id])).rows[0]?.name);

beforeAll(async () => {
  await migrate(db);
  await db.withOwner(async (tx) => {
    A = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [`atx-a-${suffix}`])).rows[0]!.id;
    B = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [`atx-b-${suffix}`])).rows[0]!.id;
  });
});
afterAll(async () => {
  await db.close();
});

describe('REQ-AUD-001 / ADR-0016 环境事务', () => {
  it('a business change and its audit row commit together', async () => {
    const id = randomUUID();
    await db.inTenant(A, async () => {
      await db.withTenant(A, (tx) => tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'ok')", [id, A]));
      await sink.record({ type: 'space.created', tenantId: A, actor: 'system', target: id });
    });
    expect(await spaceName(A, id)).toBe('ok');
    expect((await reader.rows(A)).some((r) => r.target === id)).toBe(true);
  });

  it('a failing audit write rolls the business change back', async () => {
    const id = randomUUID();
    await expect(
      db.inTenant(A, async () => {
        await db.withTenant(A, (tx) => tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'gone')", [id, A]));
        await sink.record({ type: 'INVALID TYPE', tenantId: A, actor: 'system', target: id }); // violates the type check
      }),
    ).rejects.toThrow();
    expect(await spaceName(A, id)).toBeUndefined();
  });

  it('a failed joined call rolls back only its savepoint when the caller handles it', async () => {
    const id = randomUUID();
    await db.inTenant(A, async () => {
      await db.withTenant(A, (tx) => tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'kept')", [id, A]));
      await sink.record({ type: 'BAD', tenantId: A, actor: 'system', target: id }).catch(() => undefined);
    });
    expect(await spaceName(A, id)).toBe('kept');
  });

  it('refuses another tenant inside the transaction and rolls everything back', async () => {
    const id = randomUUID();
    await expect(
      db.inTenant(A, async () => {
        await db.withTenant(A, (tx) => tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'x')", [id, A]));
        await db.withTenant(B, (tx) => tx.query('select 1'));
      }),
    ).rejects.toThrow(/cross-tenant/);
    expect(await spaceName(A, id)).toBeUndefined();
    await expect(db.inTenant(A, () => db.inTenant(B, async () => 1))).rejects.toThrow(/cross-tenant/);
    await expect(db.inTenant(A, () => db.inTenant(A, async () => 1))).rejects.toThrow(/nested tenant transaction/);
  });

  it('parallel joined calls are serialised on the one connection', async () => {
    const ids = Array.from({ length: 8 }, () => randomUUID());
    await db.inTenant(A, async () => {
      await Promise.all(ids.map((id, i) => db.withTenant(A, (tx) => tx.query('insert into spaces (id, tenant_id, name) values ($1, $2, $3)', [id, A, `p${i}`]))));
    });
    for (const id of ids) expect(await spaceName(A, id)).toMatch(/^p\d$/);
  });

  it('a nested database call inside a repository callback is refused instead of deadlocking', async () => {
    await expect(db.inTenant(A, () => db.withTenant(A, () => db.withTenant(A, (tx) => tx.query('select 1'))))).rejects.toThrow(/nested database call/);
  });

  it('an unawaited call queued inside the transaction is refused and never runs on the released connection', async () => {
    const single = new Database({ ...localDbConfig(), maxConnections: 1 });
    try {
      const id = randomUUID();
      let orphan: Promise<unknown> = Promise.resolve();
      await single.inTenant(A, async () => {
        await single.withTenant(A, (tx) => tx.query('select 1')); // keep the queue busy
        orphan = single.withTenant(A, (tx) => tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'orphan')", [id, A]));
        orphan.catch(() => undefined);
      });
      await expect(orphan).rejects.toThrow(/after the tenant transaction ended/);
      // The only pooled connection now serves tenant B: it neither sees nor received the orphan's write.
      const seenByB = await single.withTenant(B, async (tx) => (await tx.query('select 1 from spaces where id = $1', [id])).rows);
      expect(seenByB).toEqual([]);
      expect(await spaceName(A, id)).toBeUndefined();
    } finally {
      await single.close();
    }
  });

  it('work that outlives the transaction runs in its own transaction', async () => {
    let later: Promise<unknown> = Promise.resolve();
    const id = randomUUID();
    await db.inTenant(A, async () => {
      later = new Promise((r) => setTimeout(r, 20)).then(() => db.withTenant(A, (tx) => tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'later')", [id, A])));
    });
    await later;
    expect(await spaceName(A, id)).toBe('later');
  });
});
