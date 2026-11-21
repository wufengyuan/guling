// Spec 021 AC12 (REQ-OPS-004): ops_crypto_switch_to_sm — locks every non-owner login role found in pg_roles (not
// guling_bao, not superusers), restores only those, refuses with sessions of locked roles connected, rolls the switch
// transaction back on failure, stays NOLOGIN when interrupted until --resume, and on success switches every chain.
// Roles are cluster-wide: the lock briefly affects the running stack (milliseconds; restored by the procedure).
//
// Step 4.3c part 1 (2026-11-16): the migrated procedure refuses first (crypto.sm-not-enabled) until part 2. The part-2
// body is exercised by installing it without the guard line in each throw-away database (never in the stack's).
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { localDbConfig } from '../src/local.ts';
import { audit, chain, suiteDb, type SuiteDb } from './crypto-fixtures.ts';

const MIGRATION = readFileSync(resolve(import.meta.dirname, '../migrations/0032_national_crypto.sql'), 'utf8');
const GUARD = /^ {2}raise exception 'crypto\.sm-not-enabled: [^\n]*-- part-1 guard\n/m;
/** The part-2 procedure: the migrated definition minus its part-1 guard line (the rest byte for byte). */
function part2Procedure(): string {
  const start = MIGRATION.indexOf('create procedure ops_crypto_switch_to_sm()');
  const end = MIGRATION.indexOf('$$;', MIGRATION.indexOf('as $$', start) + 5) + 3;
  const def = MIGRATION.slice(start, end);
  if (start < 0 || !GUARD.test(def)) throw new Error('the part-1 guard of ops_crypto_switch_to_sm was not found');
  return def.replace('create procedure', 'create or replace procedure').replace(GUARD, '');
}

const opened: SuiteDb[] = [];
const roles: string[] = [];
afterAll(async () => {
  const d = opened[0];
  for (const r of roles) await d?.raw(`drop role if exists ${r}`).catch(() => undefined);
  await Promise.all(opened.map((x) => x.drop()));
});

async function seeded(): Promise<{ d: SuiteDb; t: string }> {
  const d = await suiteDb({ before: 1 });
  opened.push(d);
  await d.raw(part2Procedure());
  const t = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
  await audit(d, t);
  const app = d.as('guling_app');
  await app.withTenant(t, (tx) => tx.query("select dek_insert('columns', 1, 1::smallint, $1, 1, decode(repeat('ab', 32), 'hex'))", [`vault:v1:${randomBytes(60).toString('base64')}`]));
  return { d, t };
}
const canLogin = async (d: SuiteDb, names: string[]) =>
  Object.fromEntries((await d.q<{ rolname: string; rolcanlogin: boolean }>('select rolname, rolcanlogin from pg_roles where rolname = any($1)', [names])).map((r) => [r.rolname, r.rolcanlogin]));
const SERVICE = ['guling_app', 'guling_dataplane', 'guling_gateway', 'guling_archiver'];

describe('REQ-OPS-004 第一部分：切换过程在第二部分之前拒绝（crypto.sm-not-enabled），不锁定任何角色、不改动任何数据', () => {
  it('the migrated procedure refuses before reading or changing anything', async () => {
    const d = await suiteDb({ before: 1 });
    opened.push(d);
    const t = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
    await audit(d, t);
    const before = await chain(d, t);
    const suite = await d.q('select suite, switched_at, finalized_at, switch_phase, switch_locked_roles from platform_crypto_suite');
    for (const settings of [{}, { 'guling.switch_fail': 'interrupt' }] as Record<string, string>[]) {
      await expect(d.raw('call ops_crypto_switch_to_sm()', [], settings)).rejects.toThrow(/crypto\.sm-not-enabled/);
    }
    expect(await d.q('select suite, switched_at, finalized_at, switch_phase, switch_locked_roles from platform_crypto_suite')).toEqual(suite);
    expect(await chain(d, t)).toEqual(before);
    expect(await canLogin(d, SERVICE)).toEqual(Object.fromEntries(SERVICE.map((r) => [r, true])));
    // The guard is the procedure's first statement (nothing above it reads or writes).
    const firstStatement = MIGRATION.slice(MIGRATION.indexOf('create procedure ops_crypto_switch_to_sm()')).split('\nbegin\n')[1]!.split('\n')[0]!;
    expect(`${firstStatement}\n`).toMatch(GUARD);
  });
});

describe('REQ-OPS-004 切换过程：从 pg_roles 枚举并锁定全部非所有者登录角色（含 guling_backfill，不含 guling_bao）、只恢复被改动的角色、已有会话使过程中止并恢复 LOGIN、事务失败回滚并恢复、各租户链衔接、DEK 退役', () => {
  it('success: suite sm (switched, not finalized), alg-switched first then DEK retirements, chains continue in sm3, credentials expire within 24 h, roles restored, NOLOGIN roles unchanged', async () => {
    const { d, t } = await seeded();
    const tag = randomUUID().slice(0, 8);
    const lockedRole = `guling_tsw_l${tag}`;
    const idleRole = `guling_tsw_n${tag}`;
    roles.push(lockedRole, idleRole);
    await d.raw(`create role ${lockedRole} login`);
    await d.raw(`create role ${idleRole} nologin`);
    await d.raw('call ops_crypto_switch_to_sm()');
    const [p] = await d.q<{ suite: string; switched: boolean; finalized: boolean; phase: string | null }>('select suite, switched_at is not null as switched, finalized_at is not null as finalized, switch_phase as phase from platform_crypto_suite');
    expect(p).toEqual({ suite: 'sm', switched: true, finalized: false, phase: null });
    const rows = await chain(d, t);
    // The handles series has no DEK in this fixture: only the columns retirement follows.
    expect(rows.map((r) => [r.type, r.alg]).slice(-3)).toEqual([
      ['crypto.dek-created', 'sha256'],
      ['audit.alg-switched', 'sm3'],
      ['crypto.dek-retired', 'sm3'],
    ]);
    expect(rows.filter((r) => r.alg === 'sm3')[0]!.type).toBe('audit.alg-switched');
    for (const r of rows) expect(r.hash).toBe(r.recomputed);
    await audit(d, t);
    expect((await chain(d, t)).at(-1)!.alg).toBe('sm3');
    expect((await d.q<{ retired: boolean }>("select retired_at is not null as retired from tenant_data_keys where tenant_id = $1 and purpose = 'columns' and version = 1", [t]))[0]!.retired).toBe(true);
    expect(await canLogin(d, [...SERVICE, lockedRole, idleRole])).toEqual({ ...Object.fromEntries(SERVICE.map((r) => [r, true])), [lockedRole]: true, [idleRole]: false });
    // Not finalized yet; a second switch is refused.
    await expect(d.raw('call ops_crypto_switch_to_sm()')).rejects.toThrow(/already sm/);
    expect((await d.q<{ ok: boolean }>('select crypto_suite_finalize() as ok'))[0]!.ok).toBe(true);
  });

  it('a failure inside the switch transaction rolls it back and restores LOGIN: suite, audit and DEKs unchanged', async () => {
    const { d, t } = await seeded();
    const before = await chain(d, t);
    await expect(d.raw('call ops_crypto_switch_to_sm()', [], { 'guling.switch_fail': 'tx' })).rejects.toThrow(/roles restored: injected failure/);
    expect((await d.q<{ suite: string; phase: string | null }>('select suite, switch_phase as phase from platform_crypto_suite'))[0]).toEqual({ suite: 'intl', phase: null });
    expect(await chain(d, t)).toEqual(before);
    expect((await d.q<{ n: number }>('select count(*)::int as n from tenant_data_keys where tenant_id = $1 and retired_at is not null', [t]))[0]!.n).toBe(0);
    expect(await canLogin(d, SERVICE)).toEqual(Object.fromEntries(SERVICE.map((r) => [r, true])));
  });

  it('interrupted after the lock: the roles stay NOLOGIN with the list recorded until resume restores exactly them', async () => {
    const { d } = await seeded();
    await expect(d.raw('call ops_crypto_switch_to_sm()', [], { 'guling.switch_fail': 'interrupt' })).rejects.toThrow(/injected interruption/);
    try {
      const [p] = await d.q<{ phase: string; locked: string[] }>('select switch_phase as phase, switch_locked_roles as locked from platform_crypto_suite');
      expect(p!.phase).toBe('locked');
      expect(p!.locked).toEqual(expect.arrayContaining(SERVICE));
      expect(p!.locked).not.toContain('guling_bao');
      expect(p!.locked).not.toContain('guling_owner');
      expect(await canLogin(d, SERVICE)).toEqual(Object.fromEntries(SERVICE.map((r) => [r, false])));
      await expect(d.raw('call ops_crypto_switch_to_sm()')).rejects.toThrow(/in progress/);
    } finally {
      expect((await d.q<{ s: string }>('select ops_crypto_switch_resume() as s'))[0]!.s).toBe('intl');
    }
    expect(await canLogin(d, SERVICE)).toEqual(Object.fromEntries(SERVICE.map((r) => [r, true])));
    expect((await d.q<{ phase: string | null }>('select switch_phase as phase from platform_crypto_suite'))[0]!.phase).toBe(null);
  });

  it('sessions of a locked role abort the switch and restore LOGIN; the session count sees other backends of the given roles', async () => {
    const { d } = await seeded();
    // The count itself, with real sessions: a second owner connection to the scratch database is seen, the caller's own is not.
    const pg = (await import('pg')).default;
    const url = new URL(localDbConfig().ownerUrl!);
    url.pathname = `/${d.name}`;
    url.searchParams.delete('options');
    const other = new pg.Client({ connectionString: url.toString() });
    await other.connect();
    try {
      expect((await d.raw<{ n: number }>("select ops_crypto_switch_busy(array['guling_owner']) as n"))[0]!.n).toBeGreaterThanOrEqual(1);
      expect((await d.raw<{ n: number }>("select ops_crypto_switch_busy(array['guling_nobody']) as n"))[0]!.n).toBe(0);
    } finally {
      await other.end();
    }
    // The abort path (a service session found after the lock): restore, clear, refuse; nothing switched.
    await expect(d.raw('call ops_crypto_switch_to_sm()', [], { 'guling.switch_fail': 'busy' })).rejects.toThrow(/session\(s\) of locked roles are connected/);
    expect((await d.q<{ suite: string; phase: string | null }>('select suite, switch_phase as phase from platform_crypto_suite'))[0]).toEqual({ suite: 'intl', phase: null });
    expect(await canLogin(d, SERVICE)).toEqual(Object.fromEntries(SERVICE.map((r) => [r, true])));
  });
});
