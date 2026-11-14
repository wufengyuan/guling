// Spec 005: the database-computed chain, append-only rules, and tamper detection (NFR-SEC-005).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyAuditChain } from '@guling/core';
import { Database, PgAuditReader, PgAuditSink, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';

const db = new Database(localDbConfig());
const sink = new PgAuditSink(db);
const reader = new PgAuditReader(db);
const suffix = randomUUID().slice(0, 8);
const T = { a: '', b: '' };

beforeAll(async () => {
  await migrate(db);
  await db.withOwner(async (tx) => {
    T.a = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [`aud-a-${suffix}`])).rows[0]!.id;
    T.b = (await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [`aud-b-${suffix}`])).rows[0]!.id;
  });
});
/** Tenants whose chains these tests break on purpose: removed afterwards so `pnpm audit:verify` stays green. */
const tampered: string[] = [];
afterAll(async () => {
  if (tampered.length > 0) await tamper('delete from audit_events where tenant_id = any($1::uuid[])', [tampered]);
  await db.close();
});

const record = (tenantId: string, n: number) => sink.record({ type: 'test.event', tenantId, actor: 'system', target: `t-${n}`, after: { n, note: '多字节' } });
const owner = (sql: string, params: unknown[] = []) => db.withOwner((tx) => tx.query(sql, params));
/** Disable, tamper and re-enable in ONE owner transaction: other sessions never see the trigger disabled. */
const tamper = (sql: string, params: unknown[]) =>
  db.withOwner(async (tx) => {
    await tx.query('alter table audit_events disable trigger audit_events_no_update');
    await tx.query(sql, params);
    await tx.query('alter table audit_events enable trigger audit_events_no_update');
  });

describe('REQ-AUD-001 / NFR-SEC-005 审计哈希链', () => {
  it('the database assigns seq, time and hashes, ignoring caller values; the application recomputes the same chain', async () => {
    await db.withTenant(T.a, (tx) =>
      tx.query("insert into audit_events (tenant_id, seq, created_at, type, actor, target, payload, alg, prev_hash, hash) values ($1, 999, now() - interval '1 day', 'test.forged', 'system', 'x', '{}', 'sha256', $2, $2)", [T.a, 'f'.repeat(64)]),
    );
    for (let i = 0; i < 3; i++) await record(T.a, i);
    const rows = await reader.rows(T.a);
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(rows[0]!.prevHash).toBe('0'.repeat(64));
    expect(rows[0]!.hash).not.toBe('f'.repeat(64));
    expect(verifyAuditChain(T.a, rows)).toMatchObject({ ok: true, count: 4, head: rows[3]!.hash });
  });

  it('the application role cannot update, delete or truncate audit rows', async () => {
    await expect(db.withTenant(T.a, (tx) => tx.query("update audit_events set target = 'x' where seq = 1"))).rejects.toThrow(/append-only|permission denied/);
    await expect(db.withTenant(T.a, (tx) => tx.query('delete from audit_events where seq = 1'))).rejects.toThrow(/append-only|permission denied/);
    await expect(db.withTenant(T.a, (tx) => tx.query('truncate audit_events'))).rejects.toThrow(/append-only|permission denied/);
    // Even the owner is stopped by the triggers unless it disables them.
    await expect(owner("update audit_events set target = 'x' where tenant_id = $1 and seq = 1", [T.a])).rejects.toThrow(/append-only/);
    await expect(owner('truncate audit_events')).rejects.toThrow(/append-only/);
    // AC1: oversize payloads and malformed actors fail the audit write (the caller's operation is then refused).
    await expect(sink.record({ type: 'test.big', tenantId: T.a, actor: 'system', target: 'big', after: { blob: 'x'.repeat(9000) } })).rejects.toMatchObject({ status: 503 });
    await expect(sink.record({ type: 'test.actor', tenantId: T.a, actor: 'mallory', target: 't' })).rejects.toMatchObject({ status: 503 });
    // Payloads must be single-line JSON so the hash input stays unambiguous.
    for (const bad of ['not json', '{"a":\n1}']) {
      await expect(db.withTenant(T.a, (tx) => tx.query("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, 'x.y', 'system', 't', $2)", [T.a, bad]))).rejects.toThrow();
    }
  });

  it('tenants are isolated: another tenant sees none of the rows and has its own chain', async () => {
    await record(T.b, 1);
    expect((await reader.rows(T.b)).map((r) => r.seq)).toEqual([1]);
    expect(await db.withTenant(T.b, async (tx) => (await tx.query('select 1 from audit_events where tenant_id = $1', [T.a])).rows)).toEqual([]);
    await expect(db.withTenant(T.b, (tx) => tx.query("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, 'x.y', 'system', 't', '{}')", [T.a]))).rejects.toThrow(/row-level security/);
  });

  it('concurrent writers of one tenant get consecutive sequence numbers', async () => {
    const t = (await owner("insert into tenants (code, name) values ($1, $1) returning id", [`aud-c-${suffix}`])).rows[0]!.id as string;
    await Promise.all(Array.from({ length: 20 }, (_, i) => record(t, i)));
    const rows = await reader.rows(t);
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(verifyAuditChain(t, rows).ok).toBe(true);
  });

  it('a modified, deleted or inserted row is detected and located', async () => {
    const t = (await owner("insert into tenants (code, name) values ($1, $1) returning id", [`aud-d-${suffix}`])).rows[0]!.id as string;
    tampered.push(t);
    for (let i = 0; i < 5; i++) await record(t, i);
    expect(verifyAuditChain(t, await reader.rows(t)).ok).toBe(true);

    await tamper("update audit_events set payload = '{\"after\":{\"n\":99}}' where tenant_id = $1 and seq = 3", [t]);
    expect(verifyAuditChain(t, await reader.rows(t))).toEqual({ ok: false, seq: 3, reason: 'hash-mismatch' });

    // Re-hashing the modified row is not enough: the next row no longer links to it.
    const row3 = (await reader.rows(t))[2]!;
    const { auditHash } = await import('@guling/core');
    await tamper('update audit_events set hash = $2 where tenant_id = $1 and seq = 3', [t, auditHash(t, row3)]);
    expect(verifyAuditChain(t, await reader.rows(t))).toEqual({ ok: false, seq: 4, reason: 'prev-mismatch' });

    const t2 = (await owner("insert into tenants (code, name) values ($1, $1) returning id", [`aud-e-${suffix}`])).rows[0]!.id as string;
    tampered.push(t2);
    for (let i = 0; i < 4; i++) await record(t2, i);
    await tamper('delete from audit_events where tenant_id = $1 and seq = 2', [t2]);
    expect(verifyAuditChain(t2, await reader.rows(t2))).toEqual({ ok: false, seq: 2, reason: 'gap' });

    const t4 = (await owner("insert into tenants (code, name) values ($1, $1) returning id", [`aud-g-${suffix}`])).rows[0]!.id as string;
    tampered.push(t4);
    for (let i = 0; i < 3; i++) await record(t4, i);
    await tamper('delete from audit_events where tenant_id = $1 and seq = 1', [t4]);
    expect(verifyAuditChain(t4, await reader.rows(t4))).toEqual({ ok: false, seq: 1, reason: 'gap' });

    const t3 = (await owner("insert into tenants (code, name) values ($1, $1) returning id", [`aud-f-${suffix}`])).rows[0]!.id as string;
    tampered.push(t3);
    for (let i = 0; i < 3; i++) await record(t3, i);
    // Insert a forged row between 1 and 2 by shifting the later rows (triggers bypassed by the owner).
    await db.withOwner(async (tx) => {
      await tx.query('alter table audit_events disable trigger audit_events_chain');
      await tx.query('alter table audit_events disable trigger audit_events_no_update');
      await tx.query('update audit_events set seq = seq + 10 where tenant_id = $1 and seq >= 2', [t3]);
      await tx.query('update audit_events set seq = seq - 9 where tenant_id = $1 and seq >= 12', [t3]);
      await tx.query("insert into audit_events (tenant_id, seq, created_at, type, actor, target, payload, alg, prev_hash, hash) select tenant_id, 2, now(), 'test.forged', 'system', 'forged', '{}', 'sha256', hash, repeat('a', 64) from audit_events where tenant_id = $1 and seq = 1", [t3]);
      await tx.query('alter table audit_events enable trigger audit_events_chain');
      await tx.query('alter table audit_events enable trigger audit_events_no_update');
    });
    expect(verifyAuditChain(t3, await reader.rows(t3))).toEqual({ ok: false, seq: 2, reason: 'hash-mismatch' });
  });
});

describe('审计并发：租户行锁不与审计咨询锁成环', () => {
  it('set_tenant_egress and a concurrent audit write of the same tenant both commit (0013, no 40P01)', async () => {
    const t = (await owner("insert into tenants (code, name) values ($1, $1) returning id", [`aud-l-${suffix}`])).rows[0]!.id as string;
    const insert = "insert into audit_events (tenant_id, type, actor, target, payload, alg, prev_hash, hash) values ($1, 'test.lock', 'system', 'x', '{}', 'sha256', $2, $2)";
    let locked!: () => void;
    const rowLocked = new Promise<void>((r) => (locked = r));
    const other = { done: false };
    // A: lock the tenant row via the switch, then (after B holds the audit lock) write its own audit row.
    const a = db.withTenant(t, async (tx) => {
      await tx.query('select set_tenant_egress(true)');
      locked();
      const until = Date.now() + 300;
      while (!other.done && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      await tx.query(insert, [t, '0'.repeat(64)]);
    });
    // B: takes the tenant audit lock in its trigger; its foreign-key check needs KEY SHARE on the tenant row.
    const b = rowLocked.then(() => db.withTenant(t, (tx) => tx.query(insert, [t, '0'.repeat(64)]))).finally(() => (other.done = true));
    await expect(Promise.all([a, b])).resolves.toBeDefined();
    expect((await reader.rows(t)).map((r) => r.seq)).toEqual([1, 2]);
    await db.withTenant(t, (tx) => tx.query('select set_tenant_egress(false)'));
  });
});
