// Spec 020 AC3 / AC14 / N1 (NFR-SEC-001): tenant_data_keys rules in the database — versions contiguous, a new version
// retires the older ones, immutable fields, reserved only through dek_reserve, null for retired / expired / over budget,
// the server never sees the handles series, no direct insert, dek_insert limited per caller and writing its own audit,
// no deletion, crypto.* / data.reencrypted audits only from the database functions, rewrap only by the owner.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { suiteDb } from './crypto-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database({ appUrl: localDbConfig('guling_app').appUrl, maxConnections: 2 });
const dp = new Database({ appUrl: localDbConfig('guling_dataplane').appUrl, maxConnections: 2 });
const gw = new Database({ appUrl: localDbConfig('guling_gateway').appUrl, maxConnections: 2 });
const arc = new Database({ appUrl: localDbConfig('guling_archiver').appUrl, maxConnections: 2 });

const kcv = () => randomBytes(32);
const wrapped = (kek = 1) => `vault:v${kek}:${randomBytes(60).toString('base64')}`;
async function tenant(): Promise<string> {
  return (await owner.withOwner((tx) => tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [`dek-${randomUUID().slice(0, 8)}`]))).rows[0]!.id;
}
const insert = (d: Database, t: string, purpose: string, version: number, kek = 1, k = kcv()) =>
  d.withTenant(t, (tx) => tx.query<{ ok: boolean }>('select dek_insert($1, $2, 1::smallint, $3, $4, $5) as ok', [purpose, version, wrapped(kek), kek, k])).then((r) => r.rows[0]!.ok);
const rows = (t: string) => owner.withOwner((tx) => tx.query<{ purpose: string; version: number; retired_at: Date | null; reserved: string; not_after: Date; created_at: Date; verified_kek_version: number }>('select purpose, version, retired_at, reserved::text, not_after, created_at, verified_kek_version from tenant_data_keys where tenant_id = $1 order by purpose, version', [t])).then((r) => r.rows);
const asOwner = (sql: string, params: unknown[] = []) => owner.withOwner((tx) => tx.query(sql, params));

beforeAll(async () => {
  await migrate(owner);
});
afterAll(async () => {
  await Promise.all([owner.close(), app.close(), dp.close(), gw.close(), arc.close()]);
});

describe('NFR-SEC-001 tenant_data_keys（规格 020 AC3）', () => {
  it('versions are contiguous; a new version retires the older ones; 90-day not_after set by the trigger; conflict → false', async () => {
    const t = await tenant();
    await expect(insert(app, t, 'columns', 2)).rejects.toThrow(/maximum plus one/);
    expect(await insert(app, t, 'columns', 1)).toBe(true);
    expect(await insert(app, t, 'columns', 1)).toBe(false); // ON CONFLICT DO NOTHING: the loser discards its DEK
    expect(await insert(app, t, 'columns', 2)).toBe(true);
    const r = await rows(t);
    expect(r.map((x) => [x.version, x.retired_at === null])).toEqual([[1, false], [2, true]]);
    expect(r[1]!.not_after.getTime() - r[1]!.created_at.getTime()).toBe(90 * 86_400_000);
    expect(r[1]!.verified_kek_version).toBe(1);
  });

  it('dek_insert writes crypto.dek-created itself; only the documented caller per series; no direct insert, update or delete', async () => {
    const t = await tenant();
    const k = kcv();
    await insert(app, t, 'columns', 1, 1, k);
    const audit = (await asOwner("select actor, target, payload from audit_events where tenant_id = $1 and type = 'crypto.dek-created'", [t])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!.payload as string)).toEqual({ after: { alg: 1, kcv: k.toString('hex'), kekVersion: 1, purpose: 'columns', version: 1 }, before: null });
    await expect(insert(app, t, 'handles', 1)).rejects.toThrow(/may not create/);
    await expect(insert(dp, t, 'columns', 2)).rejects.toThrow(/may not create/);
    expect(await insert(dp, t, 'handles', 1)).toBe(true);
    for (const d of [app, dp, gw, arc]) {
      await expect(d.withTenant(t, (tx) => tx.query("insert into tenant_data_keys (tenant_id, purpose, version, alg, wrapped, kek_version, kcv, created_at, not_after) values ($1, 'columns', 9, 1, 'vault:v1:x', 1, $2, now(), now())", [t, kcv()]))).rejects.toThrow(/permission denied/);
      await expect(d.withTenant(t, (tx) => tx.query('update tenant_data_keys set reserved = 0, wrapped = wrapped, kek_version = 9, verified_kek_version = 9'))).rejects.toThrow(/permission denied/);
      await expect(d.withTenant(t, (tx) => tx.query('delete from tenant_data_keys'))).rejects.toThrow(/permission denied/);
    }
    for (const d of [gw]) await expect(d.withTenant(t, (tx) => tx.query('select dek_insert($1, 1, 1::smallint, $2, 1, $3)', ['columns', wrapped(), kcv()]))).rejects.toThrow(/permission denied/);
    // The owner cannot delete or truncate either; immutable fields refuse even the owner.
    await expect(asOwner('delete from tenant_data_keys where tenant_id = $1', [t])).rejects.toThrow(/cannot be deleted/);
    // Always rolled back, even if the guard were missing.
    await expect(owner.withOwner(async (tx) => { await tx.query('truncate tenant_data_keys cascade'); throw new Error('truncate was allowed (rolled back)'); })).rejects.toThrow(/cannot be deleted/);
    await expect(asOwner("update tenant_data_keys set kcv = $2 where tenant_id = $1 and purpose = 'columns'", [t, kcv()])).rejects.toThrow(/immutable/);
    await expect(asOwner("update tenant_data_keys set not_after = now() where tenant_id = $1 and purpose = 'columns'", [t])).rejects.toThrow(/immutable/);
    await expect(asOwner("update tenant_data_keys set reserved = 0 where tenant_id = $1 and purpose = 'columns' and reserved > 0", [t])).resolves.toBeDefined();
    await expect(asOwner("update tenant_data_keys set kek_version = 5 where tenant_id = $1 and purpose = 'columns'", [t])).rejects.toThrow(/ops_dek_rewrap/);
    await expect(asOwner("update tenant_data_keys set verified_kek_version = null where tenant_id = $1 and purpose = 'columns'", [t])).rejects.toThrow(/dek_mark_verified/);
  });

  it('an audit failure inside dek_insert creates no row (one transaction)', async () => {
    const t = await tenant();
    await expect(
      owner.withOwner(async (tx) => {
        await tx.query("create function pg_temp.fail_audit() returns trigger language plpgsql as $$ begin raise exception 'synthetic audit failure'; end $$");
        await tx.query('create trigger zz_fail before insert on audit_events for each row execute function pg_temp.fail_audit()');
        await tx.query("select set_config('app.tenant_id', $1, true)", [t]);
        await tx.query('set local role guling_app');
        await tx.query("select dek_insert('columns', 1, 1::smallint, $1, 1, $2)", [wrapped(), kcv()]);
      }),
    ).rejects.toThrow(/synthetic audit failure/);
    expect(await rows(t)).toEqual([]);
  });

  it('the server (and the backfill identity) never sees the handles series; the archiver only its columns', async () => {
    const t = await tenant();
    await insert(app, t, 'columns', 1);
    await insert(dp, t, 'handles', 1);
    expect((await app.withTenant(t, (tx) => tx.query('select purpose from tenant_data_keys'))).rows).toEqual([{ purpose: 'columns' }]);
    expect((await dp.withTenant(t, (tx) => tx.query('select purpose from tenant_data_keys order by purpose'))).rows).toEqual([{ purpose: 'columns' }, { purpose: 'handles' }]);
    await expect(arc.withTenant(t, (tx) => tx.query('select wrapped from tenant_data_keys'))).rejects.toThrow(/permission denied/);
    expect((await arc.withTenant(t, (tx) => tx.query('select purpose, version, kcv from tenant_data_keys'))).rows).toHaveLength(2);
    // Another tenant's rows: RLS.
    const other = await tenant();
    expect((await app.withTenant(other, (tx) => tx.query('select 1 from tenant_data_keys'))).rows).toEqual([]);
  });

  it('dek_reserve: only the current unexpired version within 2^30, per caller series; reserved only grows', async () => {
    const t = await tenant();
    await insert(app, t, 'columns', 1);
    const reserve = (d: Database, purpose: string, v: number, n: number) => d.withTenant(t, (tx) => tx.query<{ r: string | null }>('select dek_reserve($1, $2, $3)::text as r', [purpose, v, n])).then((x) => x.rows[0]!.r);
    expect(await reserve(app, 'columns', 1, 4096)).toBe('4096');
    expect(await reserve(dp, 'columns', 1, 10)).toBe('4106');
    await expect(reserve(app, 'columns', 1, 0)).rejects.toThrow(/count/);
    await expect(reserve(app, 'handles', 1, 1)).rejects.toThrow(/may not reserve/);
    await expect(reserve(gw, 'columns', 1, 1)).rejects.toThrow(/permission denied/);
    // Over budget.
    await asOwner("update tenant_data_keys set reserved = 1073741820 where tenant_id = $1 and version = 1", [t]);
    expect(await reserve(app, 'columns', 1, 10)).toBeNull();
    // Retired (a new version exists).
    await insert(app, t, 'columns', 2);
    expect(await reserve(app, 'columns', 1, 1)).toBeNull();
    expect(await reserve(app, 'columns', 2, 1)).toBe('1');
    // Expired: not_after cannot be moved (immutable), so check the predicate through a retired-by-owner version instead.
    await asOwner("select ops_dek_retire_current($1, 'columns')", [t]);
    expect(await reserve(app, 'columns', 2, 1)).toBeNull();
    expect((await asOwner("select count(*)::int as n from audit_events where tenant_id = $1 and type = 'crypto.dek-retired'", [t])).rows[0]!.n).toBe(1);
  });

  it('the wrapping must match the full Transit format (CHECK tenant_data_keys_wrapped), on insert and on rewrap', async () => {
    const t = await tenant();
    const bad = ['vault:v1:', 'vault:v0:QUJD', 'vault:v1:QUJD\n', "vault:v1:QUJD'; select 1; --", 'vault:v1:QU JD', 'vault:v1234567:QUJD', 'vault:v1:QUJD===', 'x vault:v1:QUJD'];
    for (const w of bad) {
      await expect(app.withTenant(t, (tx) => tx.query("select dek_insert('columns', 1, 1::smallint, $1, 1, $2)", [w, kcv()])), w).rejects.toThrow(/tenant_data_keys_wrapped/);
    }
    await insert(app, t, 'columns', 1);
    const old = (await asOwner("select wrapped from tenant_data_keys where tenant_id = $1 and purpose = 'columns'", [t])).rows[0]!.wrapped as string;
    for (const w of bad.map((b) => b.replace('vault:v1', 'vault:v2'))) {
      await expect(asOwner("select ops_dek_rewrap($1, 'columns', 1, $2, $3, 2)", [t, old, w]), w).rejects.toThrow(/tenant_data_keys_wrapped/);
    }
    expect((await asOwner("select wrapped from tenant_data_keys where tenant_id = $1 and purpose = 'columns'", [t])).rows[0]!.wrapped).toBe(old);
  });

  it('AC14: rewrap only through ops_dek_rewrap (owner): compare-and-swap, history row, crypto.dek-rewrapped; then dek_mark_verified', async () => {
    const t = await tenant();
    await insert(app, t, 'columns', 1);
    const old = (await asOwner("select wrapped from tenant_data_keys where tenant_id = $1 and purpose = 'columns'", [t])).rows[0]!.wrapped as string;
    for (const d of [app, dp]) await expect(d.withTenant(t, (tx) => tx.query("select ops_dek_rewrap($1, 'columns', 1, $2, $3, 2)", [t, old, wrapped(2)]))).rejects.toThrow(/permission denied/);
    expect((await asOwner("select ops_dek_rewrap($1, 'columns', 1, 'vault:v1:stale', $2, 2) as ok", [t, wrapped(2)])).rows[0]!.ok).toBe(false);
    const next = wrapped(2);
    expect((await asOwner("select ops_dek_rewrap($1, 'columns', 1, $2, $3, 2) as ok", [t, old, next])).rows[0]!.ok).toBe(true);
    expect((await asOwner('select kek_version, wrapped from tenant_data_key_wraps where tenant_id = $1', [t])).rows).toEqual([{ kek_version: 1, wrapped: old }]);
    expect((await asOwner("select payload from audit_events where tenant_id = $1 and type = 'crypto.dek-rewrapped'", [t])).rows[0]!.payload).toContain('"fromKek":1');
    const r = (await asOwner("select kek_version, verified_kek_version from tenant_data_keys where tenant_id = $1 and purpose = 'columns'", [t])).rows[0]!;
    expect(r).toEqual({ kek_version: 2, verified_kek_version: 1 });
    // Service roles cannot read or write the history table.
    for (const d of [app, dp, gw, arc]) await expect(d.withTenant(t, (tx) => tx.query('select 1 from tenant_data_key_wraps'))).rejects.toThrow(/permission denied/);
    await expect(dp.withTenant(t, (tx) => tx.query("select dek_mark_verified('columns', 1, 2)"))).rejects.toThrow(/may not verify/);
    expect((await app.withTenant(t, (tx) => tx.query<{ ok: boolean }>("select dek_mark_verified('columns', 1, 1) as ok"))).rows[0]!.ok).toBe(false);
    expect((await app.withTenant(t, (tx) => tx.query<{ ok: boolean }>("select dek_mark_verified('columns', 1, 2) as ok"))).rows[0]!.ok).toBe(true);
    expect((await rows(t))[0]!.verified_kek_version).toBe(2);
  });

  it('N1: service roles cannot write crypto.* or data.reencrypted audit rows directly', async () => {
    const t = await tenant();
    for (const d of [app, dp, gw]) {
      for (const type of ['crypto.dek-created', 'crypto.dek-rewrapped', 'data.reencrypted']) {
        await expect(d.withTenant(t, (tx) => tx.query("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, $2, 'system', 'x', '{}')", [t, type]))).rejects.toThrow(/written only by the database functions/);
      }
    }
  });
});

const smkek = (k = 1) => `smkek:v${k}:${randomBytes(60).toString('base64')}`;
describe('REQ-OPS-004 dek_insert 按套件限制 alg、data-plane 不能登记列 DEK（规格 021 AC9）', () => {
  it('intl creates only alg 1 (vault:), sm only alg 2 (smkek: / hsm:); the wrapping prefix must name the KEK version', async () => {
    for (const suite of ['intl', 'sm'] as const) {
      const d = await suiteDb({ init: suite });
      try {
        const t = await d.tenant();
        const appx = d.as('guling_app');
        const dpx = d.as('guling_dataplane');
        const ins = (db: Database, purpose: string, alg: number, w: string, v = 1) =>
          db.withTenant(t, (tx) => tx.query<{ ok: boolean }>('select dek_insert($1, $2, $3::smallint, $4, 1, $5) as ok', [purpose, v, alg, w, kcv()])).then((r) => r.rows[0]!.ok);
        if (suite === 'intl') {
          await expect(ins(appx, 'columns', 2, smkek())).rejects.toThrow(/creates only alg 1/);
          expect(await ins(appx, 'columns', 1, wrapped())).toBe(true);
        } else {
          await expect(ins(appx, 'columns', 1, wrapped())).rejects.toThrow(/creates only alg 2/);
          await expect(ins(appx, 'columns', 2, wrapped())).rejects.toThrow(/tenant_data_keys_wrapped/);
          await expect(ins(appx, 'columns', 2, smkek(2))).rejects.toThrow(/tenant_data_keys_wrapped/);
          expect(await ins(appx, 'columns', 2, smkek())).toBe(true);
          expect(await ins(appx, 'columns', 2, `hsm:vendor-x:v1:${randomBytes(60).toString('base64')}`, 2)).toBe(true);
          // The data plane can wrap with the columns KEK in software (R30) but cannot register a columns DEK.
          await expect(ins(dpx, 'columns', 3, smkek())).rejects.toThrow(/may not create/);
          expect(await ins(dpx, 'handles', 2, smkek())).toBe(true);
        }
      } finally {
        await d.drop();
      }
    }
  });
});
