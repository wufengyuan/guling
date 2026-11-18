// Spec 019 AC8: the database roles. guling_bao is stated as it is — equivalent to every service role (it can grant itself
// SET and switch) — and controlled by its source address, its OpenBao-only password and the pg_auth_members baseline.
// Migrations never read, set or rewrite a password. The OpenBao-dependent checks (rotation under load, retired passwords,
// pg_hba sources, statement log) are in roles-openbao.isolation.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, MIGRATIONS_DIR, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { scratchDb } from './scratch-db.ts';

const db = new Database(localDbConfig());
const SERVICE_ROLES = ['guling_app', 'guling_archiver', 'guling_dataplane', 'guling_gateway', 'guling_pkgsrc'] as const;
const owner = <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) => db.withOwner((tx) => tx.query<R>(sql, params));

/**
 * Every pg_auth_members row touching a service role or guling_bao must be exactly this (spec 019 AC8 baseline). Spec 020
 * adds guling_backfill → guling_bao (ADMIN OPTION) while the role exists: from migration 0019 until 0020 drops it.
 */
export const AUTH_MEMBERS_BASELINE = SERVICE_ROLES.map((r) => `${r} → guling_bao admin=true inherit=false set=false`);
const BACKFILL_ROW = 'guling_backfill → guling_bao admin=true inherit=false set=false';
async function baseline(): Promise<string[]> {
  const exists = (await owner("select 1 from pg_roles where rolname = 'guling_backfill'")).rows.length > 0;
  return exists ? [...AUTH_MEMBERS_BASELINE.slice(0, 2), BACKFILL_ROW, ...AUTH_MEMBERS_BASELINE.slice(2)] : AUTH_MEMBERS_BASELINE;
}
export const AUTH_MEMBERS_SQL = `select r.rolname as role, m.rolname as member, a.admin_option, a.inherit_option, a.set_option
   from pg_auth_members a join pg_roles r on r.oid = a.roleid join pg_roles m on m.oid = a.member
  where r.rolname = any($1) or m.rolname = any($1) order by 1, 2`;

const verifiers = () => owner<{ rolname: string; v: string | null }>('select rolname, rolpassword as v from pg_authid where rolname = any($1) order by rolname', [[...SERVICE_ROLES, 'guling_bao', 'guling_owner']]);

beforeAll(async () => {
  await migrate(db);
});
afterAll(async () => {
  await db.close();
});

describe('REQ-OPS-004 数据库角色（规格 019 AC8）', () => {
  it('service roles: login, no superuser / createdb / createrole / bypassrls, noinherit; guling_bao only adds createrole', async () => {
    const { rows } = await owner<{ rolname: string; rolcanlogin: boolean; rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolbypassrls: boolean; rolinherit: boolean }>(
      'select rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit from pg_roles where rolname = any($1) order by rolname',
      [[...SERVICE_ROLES, 'guling_bao']],
    );
    expect(rows.map((r) => r.rolname)).toEqual(['guling_app', 'guling_archiver', 'guling_bao', 'guling_dataplane', 'guling_gateway', 'guling_pkgsrc']);
    for (const r of rows) {
      expect({ ...r, rolname: undefined }, r.rolname).toEqual({ rolname: undefined, rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: r.rolname === 'guling_bao', rolbypassrls: false, rolinherit: false });
    }
  });

  it('pg_auth_members equals the baseline exactly (one extra row fails)', async () => {
    const { rows } = await owner<{ role: string; member: string; admin_option: boolean; inherit_option: boolean; set_option: boolean }>(AUTH_MEMBERS_SQL, [[...SERVICE_ROLES, 'guling_bao']]);
    expect(rows.map((r) => `${r.role} → ${r.member} admin=${r.admin_option} inherit=${r.inherit_option} set=${r.set_option}`)).toEqual(await baseline());
  });

  it('guling_bao is equivalent to every service role: it can grant itself SET and switch (stated, not denied)', async () => {
    const who = await db.withOwner(async (tx) => {
      await tx.query('set local role guling_bao');
      await tx.query('grant guling_dataplane to guling_bao with set true');
      await tx.query('set local role guling_dataplane');
      const r = (await tx.query<{ u: string }>('select current_user as u')).rows[0]!.u;
      throw Object.assign(new Error('rollback'), { who: r });
    }).catch((e: { who?: string }) => e.who);
    expect(who).toBe('guling_dataplane');
    // The transaction rolled back: the baseline is intact.
    const { rows } = await owner(AUTH_MEMBERS_SQL, [[...SERVICE_ROLES, 'guling_bao']]);
    expect(rows).toHaveLength((await baseline()).length);
  });

  it('guling_bao cannot grant SUPERUSER or BYPASSRLS, cannot alter the owner, cannot grant itself the owner role', async () => {
    for (const sql of ['alter role guling_app superuser', 'alter role guling_app bypassrls', "alter role guling_owner password 'SCRAM-SHA-256$4096:AAAA$AAAA:AAAA'", 'grant guling_owner to guling_bao']) {
      await expect(
        db.withOwner(async (tx) => {
          await tx.query('set local role guling_bao');
          await tx.query(sql);
        }),
        sql,
      ).rejects.toThrow(/permission denied|must be superuser|must have admin option|only superusers/i);
    }
  });

  it('re-running migration 0018 changes no SCRAM verifier (migrations never touch passwords)', { timeout: 120_000 }, async () => {
    const before = (await verifiers()).rows;
    const sql = readFileSync(join(MIGRATIONS_DIR, '0018_service_roles.sql'), 'utf8');
    expect(sql).not.toMatch(/\bpassword\b/i);
    // In a scratch database at 0018 (roles and their verifiers are cluster-wide): re-running 0018 in the main database after
    // 0020 would refer to dropped columns, and committing it would undo later revocations (spec 020).
    const x = await scratchDb('0018');
    try {
      await x.owner.withOwner((tx) => tx.query(sql));
    } finally {
      await x.drop();
    }
    const after = (await verifiers()).rows;
    expect(after).toEqual(before);
  });

  it('every service role and guling_bao may connect to the database', async () => {
    const { rows } = await owner<{ r: string; ok: boolean }>("select r, has_database_privilege(r, current_database(), 'CONNECT') as ok from unnest($1::text[]) r", [[...SERVICE_ROLES, 'guling_bao']]);
    expect(rows.every((r) => r.ok)).toBe(true);
  });
});
