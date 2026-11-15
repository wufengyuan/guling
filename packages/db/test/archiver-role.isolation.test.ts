// Spec 018 AC4 (T002): only guling_archiver writes checkpoints and runs the purge functions; it cannot bypass RLS, has
// no delete grants; guling_app only reads the new tables. The role's password is set from a SCRAM verifier only once.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, PAYLOAD_COLUMN_SQL, plaintextPayloadColumnExists, roleWithoutPassword, scramVerifier } from '../src/index.ts';
import { archiverDb, db, newTenant, owner, type Fixture } from './archive-fixtures.ts';

const adb = archiverDb();
let A: Fixture;
beforeAll(async () => {
  await migrate(db);
  A = await newTenant('role');
});
afterAll(async () => {
  await adb.close();
  await db.close();
});

describe('REQ-AUD-003 / NFR-SEC-005 数据库角色（规格 018 AC4）', () => {
  it('guling_archiver is not a superuser and cannot bypass RLS', async () => {
    const r = (await owner("select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb from pg_roles where rolname = 'guling_archiver'")).rows[0]!;
    expect(r).toEqual({ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false });
    // Without a tenant context the archiver sees no tenant rows.
    expect((await adb.withPlatform((tx) => tx.query('select * from audit_events limit 1'))).rows).toEqual([]);
  });

  it.each(['audit_checkpoints', 'audit_checkpoint_leaves', 'audit_archive_receipts', 'audit_break_acks'])('guling_app cannot insert into %s', async (table) => {
    await expect(db.withTenant(A.tenantId, (tx) => tx.query(`insert into ${table} (tenant_id) values ($1)`, [A.tenantId]))).rejects.toThrow(/permission denied/);
  });

  it('guling_app cannot run purge_session or sessions_to_purge; guling_archiver cannot set the retention or acknowledge', async () => {
    await expect(db.withTenant(A.tenantId, (tx) => tx.query('select * from purge_session($1, 3)', [A.tenantId]))).rejects.toThrow(/permission denied/);
    await expect(db.withTenant(A.tenantId, (tx) => tx.query('select * from sessions_to_purge(10)'))).rejects.toThrow(/permission denied/);
    await expect(adb.withTenant(A.tenantId, (tx) => tx.query('select * from set_tenant_session_retention(400, $1)', [A.adminId]))).rejects.toThrow(/permission denied/);
    await expect(adb.withTenant(A.tenantId, (tx) => tx.query("insert into audit_break_acks (tenant_id, seq, kind, code, ticket, body, hash) values ($1, 0, 'chain', 'abc', 'T-1', '{}', 'x')", [A.tenantId]))).rejects.toThrow(/permission denied/);
    expect((await adb.withTenant(A.tenantId, (tx) => tx.query('select * from sessions_to_purge(10)'))).rows).toEqual([]);
  });

  it('neither role can delete session data or rewrite checkpoints', async () => {
    for (const d of [db, adb]) {
      for (const t of ['sessions', 'session_events', 'approvals', 'tool_writes', 'break_glass', 'kernel_credentials', 'audit_checkpoints']) {
        await expect(d.withTenant(A.tenantId, (tx) => tx.query(`delete from ${t}`))).rejects.toThrow(/permission denied/);
      }
    }
  });

  it('the SCRAM verifier has PostgreSQL\'s stored form and the plaintext never appears in it', () => {
    const password = randomBytes(24).toString('base64url');
    const v = scramVerifier(password);
    expect(v).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/);
    expect(v).not.toContain(password);
    expect(scramVerifier(password, Buffer.alloc(16, 1))).toBe(scramVerifier(password, Buffer.alloc(16, 1)));
  });

  it('pnpm stack:up set the archiver password once: the role has one (the migration never sets it)', async () => {
    expect(await db.withOwner((tx) => roleWithoutPassword(tx, 'guling_archiver'))).toBe(false);
    const migrations = (await owner("select count(*)::int as n from schema_migrations where file = '0017_audit_archive.sql'")).rows[0]!.n;
    expect(migrations).toBe(1);
  });

  it('the plaintext gate sees session_events.payload through the catalogs, even for a role without any privilege on it (L3)', async () => {
    // Spec 020: after 0020 the column is gone; the gate must agree with the catalogs in both states.
    const exists = (await db.withOwner((tx) => tx.query("select 1 from pg_attribute where attrelid = 'session_events'::regclass and attname = 'payload' and not attisdropped"))).rows.length;
    expect(await plaintextPayloadColumnExists(adb)).toBe(exists === 1);
    const seen = await db.withOwner(async (tx) => {
      await tx.query('create role guling_test_noprivs nologin');
      await tx.query('set local role guling_test_noprivs');
      const viaCatalog = (await tx.query(PAYLOAD_COLUMN_SQL)).rows.length;
      const viaInfoSchema = (await tx.query("select 1 from information_schema.columns where table_name = 'session_events' and column_name = 'payload'")).rows.length;
      await tx.query('reset role');
      await tx.query('drop role guling_test_noprivs');
      return { viaCatalog, viaInfoSchema };
    });
    // information_schema hides it (the gate would open); the catalog query does not.
    expect(seen).toEqual({ viaCatalog: exists, viaInfoSchema: 0 });
  });

  it('guling_archiver reads only the tenant and session columns it needs (L2)', async () => {
    await expect(adb.withTenant(A.tenantId, (tx) => tx.query('select title_enc from sessions limit 1'))).rejects.toThrow(/permission denied/);
    await expect(adb.withPlatform((tx) => tx.query('select name from tenants limit 1'))).rejects.toThrow(/permission denied/);
    expect((await adb.withPlatform((tx) => tx.query('select id, code from tenants where id = $1', [A.tenantId]))).rows).toHaveLength(1);
  });
});
